#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
AF1 空中商城 · 品牌官网商品核验与人工审核巡检脚本 (scripts/daily_mall_updater.py)
严格区分「尝试巡检 (lastCheckedDate)」与「核实通过 (lastVerifiedDate)」：
1. 逐个访问商品 officialUrl，网络超时、HTTP 4xx/5xx 均判定失败（严禁返回 True）；
2. 仅从官方页面结构化数据（JSON-LD Product/Offer、product:price:amount 等）提取官方价格，
   绝不根据 RSS 新闻标题推断或修改商品价格；
3. 仅当官方页面可达、命中目标型号且结构化价格与当前记录一致时，才更新该商品的 lastVerifiedDate；
4. 若遇到官网超时、404、价格变动或页面无可靠价格信息，保留上次核实的价格、日期与来源，
   标记为待人工审核 (needsManualReview=True) 并汇总到 meta.pendingReviewCount。
"""
import argparse
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone

CST = timezone(timedelta(hours=8))
DATA_FILE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "mall_products.json")

BRAND_RSS_QUERIES = [
    "DJI 大疆 无人机 新品 OR 售价 OR 套装",
    "道通智能 OR 极飞科技 OR 纵横股份 无人机 发布",
    "亿航 EH216-S OR 小鹏汇天 陆地航母 OR 峰飞 盛世龙 OR 沃飞 AE200 价格 OR 交付",
]


def fetch_official_page(url: str, timeout: int = 10) -> dict:
    """实际访问商品官方页面，返回 {ok, status, html, error}。异常绝不返回 ok=True。"""
    if not url or not url.startswith(("http://", "https://")):
        return {"ok": False, "status": 0, "html": "", "error": "invalid_url"}
    try:
        req = urllib.request.Request(
            url,
            method="GET",
            headers={
                "User-Agent": "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)",
                "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
            },
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            if status >= 400:
                return {"ok": False, "status": status, "html": "", "error": f"http_{status}"}
            raw = resp.read(262144)
            html = raw.decode("utf-8", errors="ignore")
            return {"ok": True, "status": status, "html": html, "error": ""}
    except urllib.error.HTTPError as e:
        return {"ok": False, "status": int(getattr(e, "code", 0) or 0), "html": "", "error": f"http_{getattr(e, 'code', 'err')}"}
    except TimeoutError:
        return {"ok": False, "status": 0, "html": "", "error": "timeout"}
    except Exception as e:
        reason = "timeout" if "timed out" in str(e).lower() else type(e).__name__
        return {"ok": False, "status": 0, "html": "", "error": reason}


def extract_structured_price(html: str):
    """
    仅从官方页面结构化元信息提取可靠价格（JSON-LD Product/Offer 或 meta product:price:amount）。
    无法可靠提取时返回 None，交由人工审核，不通过正则猜文本数字。
    """
    if not html:
        return None

    # 1. JSON-LD <script type="application/ld+json">
    for m in re.finditer(r'<script[^>]+type=["\']application/ld\+json["\'][^>]*>([\s\S]*?)</script>', html, re.IGNORECASE):
        try:
            payload = json.loads(m.group(1).strip())
        except Exception:
            continue
        nodes = payload if isinstance(payload, list) else [payload]
        for node in nodes:
            if not isinstance(node, dict):
                continue
            graph = node.get("@graph")
            subnodes = graph if isinstance(graph, list) else [node]
            for item in subnodes:
                if not isinstance(item, dict):
                    continue
                offers = item.get("offers")
                offer_list = offers if isinstance(offers, list) else ([offers] if isinstance(offers, dict) else [])
                for off in offer_list:
                    if not isinstance(off, dict):
                        continue
                    raw_p = off.get("price") or off.get("lowPrice")
                    if raw_p is not None:
                        try:
                            val = float(str(raw_p).replace(",", "").strip())
                            if val > 0:
                                return {
                                    "price": val,
                                    "currency": str(off.get("priceCurrency") or "CNY").upper(),
                                    "source": "json-ld",
                                }
                        except ValueError:
                            pass

    # 2. OpenGraph / Product meta price tags
    m_meta = re.search(
        r'<meta[^>]+(?:property|name)=["\'](?:product:price:amount|og:price:amount)["\'][^>]+content=["\']([\d,\.]+)["\']',
        html,
        re.IGNORECASE,
    )
    if m_meta:
        try:
            val = float(m_meta.group(1).replace(",", "").strip())
            if val > 0:
                m_cur = re.search(
                    r'<meta[^>]+(?:property|name)=["\'](?:product:price:currency|og:price:currency)["\'][^>]+content=["\']([A-Za-z]{3})["\']',
                    html,
                    re.IGNORECASE,
                )
                return {
                    "price": val,
                    "currency": m_cur.group(1).upper() if m_cur else "CNY",
                    "source": "meta-tag",
                }
        except ValueError:
            pass

    return None


def page_matches_product(html: str, prod: dict) -> bool:
    """核验官方页面文本是否包含该机型/型号核心标识，避免跳转至通用首页或404软页。"""
    if not html:
        return False
    lower = html.lower()
    name = str(prod.get("name") or "").strip()
    prod_id = str(prod.get("id") or "").strip().lower()
    tokens = [t.lower() for t in re.findall(r"[A-Za-z0-9\-]{3,}", name)]
    if prod_id:
        tokens.extend([t for t in prod_id.split("-") if len(t) >= 3])
    tokens = list(dict.fromkeys(tokens))
    if not tokens:
        return name.lower() in lower if name else False
    return any(tok in lower for tok in tokens)


def get_stored_numeric_price(prod: dict):
    """提取商品当前存储的基准数值价格（若为官方询价/未公开则返回 None）。"""
    for key in ("price", "basePrice", "officialPrice"):
        val = prod.get(key)
        if isinstance(val, (int, float)) and val > 0:
            return float(val)
    pkgs = prod.get("packages")
    if isinstance(pkgs, list) and pkgs:
        p0 = pkgs[0].get("price")
        if isinstance(p0, (int, float)) and p0 > 0:
            return float(p0)
    return None


def verify_product_record(prod: dict, today_str: str, fetch_fn=fetch_official_page) -> dict:
    """
    对单个商品执行官方信息源核验。
    - 总是更新 lastCheckedDate = today_str（记录巡检尝试）
    - 仅当官方页面可达 + 命中型号 + 结构化价格存在且与记录一致时，才更新 lastVerifiedDate = today_str
    - 其余情况（超时 / 404 / 价格变化 / 无结构化价格）一律保留原 lastVerifiedDate 与价格，标记待人工审核。
    """
    prod["lastCheckedDate"] = today_str
    url = str(prod.get("officialUrl") or "").strip()
    resp = fetch_fn(url)

    if not resp.get("ok"):
        prod["verificationStatus"] = "needs_review"
        prod["needsManualReview"] = True
        prod["verificationNote"] = f"官网巡检失败 ({resp.get('error') or resp.get('status')})，保留上次核实数据"
        return {"verified": False, "reason": resp.get("error") or "unreachable"}

    html = resp.get("html", "")
    if not page_matches_product(html, prod):
        prod["verificationStatus"] = "needs_review"
        prod["needsManualReview"] = True
        prod["verificationNote"] = "官网页面未匹配到该机型标识，需人工核实链接"
        return {"verified": False, "reason": "product_mismatch"}

    extracted = extract_structured_price(html)
    stored_price = get_stored_numeric_price(prod)

    if extracted is None:
        prod["verificationStatus"] = "needs_manual_price_review"
        prod["needsManualReview"] = True
        prod["verificationNote"] = "官网可达但未提供可自动提取的结构化价格，保留上次核实记录待人工复核"
        return {"verified": False, "reason": "no_structured_price"}

    detected_price = extracted["price"]
    if stored_price is not None and abs(detected_price - stored_price) > max(1.0, stored_price * 0.005):
        prod["verificationStatus"] = "price_changed_review"
        prod["needsManualReview"] = True
        prod["detectedOfficialPrice"] = detected_price
        prod["detectedCurrency"] = extracted.get("currency", "CNY")
        prod["verificationNote"] = f"检测到官网结构化价格变动（当前记录 {stored_price:g} -> 官网 {detected_price:g}），待人工审核确认"
        return {"verified": False, "reason": "price_changed", "detectedPrice": detected_price}

    # 官方页面可达、命中机型且结构化价格核验一致 -> 正式更新 lastVerifiedDate
    prod["lastVerifiedDate"] = today_str
    prod["verificationStatus"] = "verified"
    prod["needsManualReview"] = False
    prod.pop("detectedOfficialPrice", None)
    prod["verificationNote"] = f"官网直连核验通过 ({extracted.get('source')})"
    return {"verified": True, "reason": "ok"}


def fetch_latest_product_signals():
    """RSS 仅作为行业新品线索参考，严禁用于推断价格或标记商品已验证。"""
    signals = []
    for q in BRAND_RSS_QUERIES:
        encoded_q = urllib.parse.quote(q)
        url = f"https://news.google.com/rss/search?q={encoded_q}&hl=zh-CN&gl=CN&ceid=CN:zh-Hans"
        try:
            req = urllib.request.Request(
                url,
                headers={"User-Agent": "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"},
            )
            with urllib.request.urlopen(req, timeout=10) as resp:
                xml_bytes = resp.read()
            root = ET.fromstring(xml_bytes)
            for item in root.findall("./channel/item")[:3]:
                title = (item.findtext("title") or "").strip()
                link = (item.findtext("link") or "").strip()
                if title and link.startswith(("http://", "https://")):
                    signals.append({"title": title, "url": link})
        except Exception as e:
            print(f"[WARN] Mall RSS signal check skipped for '{q}': {e}")
    return signals


def main():
    parser = argparse.ArgumentParser(description="AF1 Sky Mall official product verification script")
    parser.add_argument("--today", help="Override current date (YYYY-MM-DD, Asia/Shanghai)")
    parser.add_argument("--skip-rss", action="store_true", help="Skip optional RSS market signals")
    args = parser.parse_args()

    now_cst = datetime.now(CST)
    today_str = args.today.strip() if args.today else now_cst.strftime("%Y-%m-%d")

    if not os.path.exists(DATA_FILE):
        print(f"[ERROR] {DATA_FILE} not found.")
        return

    with open(DATA_FILE, "r", encoding="utf-8") as f:
        mall_db = json.load(f)

    products = mall_db.get("products", [])
    verified_count = 0
    review_ids = []

    for prod in products:
        res = verify_product_record(prod, today_str)
        if res["verified"]:
            verified_count += 1
        else:
            review_ids.append(prod.get("id", prod.get("name", "unknown")))

    signals = [] if args.skip_rss else fetch_latest_product_signals()

    meta = mall_db.get("meta", {})
    meta["lastCheckedDate"] = today_str
    meta["totalProducts"] = len(products)
    meta["verifiedTodayCount"] = verified_count
    meta["pendingReviewCount"] = len(review_ids)
    meta["pendingReviewIds"] = review_ids
    if verified_count > 0:
        meta["lastUpdatedDate"] = today_str
    if signals:
        meta["latestMarketSignal"] = signals[0]["title"]
    mall_db["meta"] = meta
    mall_db["products"] = products

    with open(DATA_FILE, "w", encoding="utf-8") as f:
        json.dump(mall_db, f, ensure_ascii=False, indent=2)

    print(
        f"[OK] Checked {len(products)} products on {today_str}: "
        f"{verified_count} verified from official source, {len(review_ids)} pending manual review."
    )


if __name__ == "__main__":
    main()
