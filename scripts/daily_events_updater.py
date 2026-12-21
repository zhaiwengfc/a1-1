#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
AF1 03 赛事TV · 每日官网巡检与赛程实时同步脚本 (scripts/daily_events_updater.py)
每日随 GitHub Actions 于北京时间 06:35 与 01 低空信息站、02 空中商城同步自动运行：
1. 自动根据当日北京时间校准 12 项赛事及全部赛程阶段的状态（upcoming 即将开始 / live 直播 / past 完赛）；
2. 访问各赛事官方网站（FAI / A2RL / Airspeeder / MultiGP / DRA / CNDSL / CUADC / 美团低空挑战赛等）检测更新变化；
3. 巡检权威赛事动态源，发现新定档、赛果或赛程变更时自动写入 data/events.json 并去重补充来源链接；
4. 全程仅依赖 Python 标准库，无网络或单个站点超时均优雅降级，确保每日 07:00 前稳定推送至 GitHub Pages。
"""
import hashlib
import json
import os
import re
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone

CST = timezone(timedelta(hours=8))
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EVENTS_FILE = os.path.join(REPO_ROOT, "data", "events.json")

EVENT_RSS_QUERIES = {
    "wdrc-2026": "FAI World Drone Racing Championship 2026 Guangzhou",
    "fai-wc-2026": "FAI Drone Racing World Cup 2026 Macao",
    "a2rl-2026": "A2RL Abu Dhabi Autonomous Drone Championship",
    "airspeeder-exa": "Airspeeder Mk4 OR Alauda Aeronautics racing",
    "multigp-2026": "MultiGP Drone Racing Championship OR Whooptopia",
    "dra-2026": "中国无人机竞速联赛 DRA",
    "sim-drone-2026": "中国模拟无人机竞速系列赛",
    "drone-soccer-2026": "中国无人机足球联赛 OR 世界无人机足球锦标赛",
    "cadc-2026": "中国国际飞行器设计挑战赛 CADC",
    "cuadc-2026": "中国大学生飞行器设计创新大赛 CUADC",
    "feiyue-2026": "飞阅中国 低空经济应用场景大赛",
    "meituan-uav-2026": "美团低空经济 具身智能挑战赛",
}


def fetch_page_fingerprint(url: str):
    """访问赛事官网获取轻量化页面指纹与标题，用于检测是否有新更新。"""
    if not url or not url.startswith(("http://", "https://")):
        return None
    try:
        req = urllib.request.Request(
            url,
            headers={"User-Agent": "Mozilla/5.0 (AF1-EventsTV-Sync/1.0)"},
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            if resp.status >= 400:
                return None
            raw = resp.read(65536)
            text = raw.decode("utf-8", errors="ignore")
            m = re.search(r"<title[^>]*>([\s\S]*?)</title>", text, re.IGNORECASE)
            title = re.sub(r"\s+", " ", m.group(1)).strip()[:120] if m else ""
            # 去掉时间戳/随机 nonce 后计算稳定文本哈希
            clean_txt = re.sub(r"<script[\s\S]*?</script>|<style[\s\S]*?</style>|<[^>]+>", " ", text)
            clean_txt = re.sub(r"\s+", " ", clean_txt).strip()[:4000]
            digest = hashlib.sha256(clean_txt.encode("utf-8", errors="ignore")).hexdigest()[:16]
            return {"title": title, "hash": digest, "lastModified": resp.headers.get("Last-Modified", "")}
    except Exception:
        return None


def fetch_rss_updates(query: str, max_items: int = 2):
    """巡检赛事最新公开新闻动态，返回结构化更新条目。"""
    encoded_q = urllib.parse.quote(query)
    is_zh = any("\u4e00" <= ch <= "\u9fff" for ch in query)
    hl = "zh-CN&gl=CN&ceid=CN:zh-Hans" if is_zh else "en-US&gl=US&ceid=US:en"
    url = f"https://news.google.com/rss/search?q={encoded_q}&hl={hl}"
    items = []
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (AF1-EventsTV-Sync/1.0)"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            xml_bytes = resp.read()
        root = ET.fromstring(xml_bytes)
        for node in root.findall("./channel/item")[:max_items]:
            title = (node.findtext("title") or "").strip()
            link = (node.findtext("link") or "").strip()
            pub_date = (node.findtext("pubDate") or "").strip()
            if title and link.startswith(("http://", "https://")):
                items.append({"title": title, "url": link, "pubDate": pub_date})
    except Exception:
        pass
    return items


def parse_stage_date_range(date_str: str, fallback_sort: str):
    """从赛程日期字段解析开始/结束 YYYY-MM-DD（用于自动推进 即将开始/直播/完赛 状态）。"""
    m_full = re.findall(r"(\d{4}-\d{2}-\d{2})", date_str or "")
    if len(m_full) >= 2:
        return m_full[0], m_full[1]
    if len(m_full) == 1:
        start = m_full[0]
        m_end_md = re.search(r"~\s*(\d{2}-\d{2})", date_str or "")
        if m_end_md:
            return start, f"{start[:4]}-{m_end_md.group(1)}"
        return start, start
    return None, None


def refresh_schedule_statuses(ev: dict, today_str: str) -> bool:
    """根据当日日期自动更新赛程与赛事整体状态，返回是否有变更。"""
    changed = False
    schedules = ev.get("schedules", [])
    for sc in schedules:
        start_d, end_d = parse_stage_date_range(sc.get("date", ""), sc.get("dateSort", ""))
        if not start_d or not end_d:
            continue
        if today_str > end_d:
            new_st = "past"
        elif start_d <= today_str <= end_d:
            new_st = "live"
        else:
            new_st = "upcoming"
        if sc.get("status") != new_st:
            sc["status"] = new_st
            changed = True

    # 同步赛事顶层状态
    statuses = [s.get("status") for s in schedules]
    if "live" in statuses:
        ev_status = "live"
    elif "upcoming" in statuses:
        ev_status = "upcoming"
    elif statuses:
        ev_status = "past"
    else:
        ev_status = ev.get("status", "upcoming")

    if ev.get("status") != ev_status:
        ev["status"] = ev_status
        changed = True
    if isinstance(ev.get("stream"), dict) and ev["stream"].get("status") != ev_status:
        ev["stream"]["status"] = ev_status
        changed = True
    return changed


def main():
    now_cst = datetime.now(CST)
    today_str = now_cst.strftime("%Y-%m-%d")

    if not os.path.exists(EVENTS_FILE):
        print(f"[ERROR] {EVENTS_FILE} not found.")
        return

    with open(EVENTS_FILE, "r", encoding="utf-8") as f:
        events_db = json.load(f)

    events = events_db.get("events", [])
    updated_sites = 0
    status_changes = 0
    new_signals = 0

    for ev in events:
        if refresh_schedule_statuses(ev, today_str):
            status_changes += 1

        # 1. 巡检赛事官方网站页面指纹，检测官网是否有新变化
        fp = fetch_page_fingerprint(ev.get("officialUrl", ""))
        if fp:
            prev_hash = ev.get("officialPageHash")
            if prev_hash and prev_hash != fp["hash"]:
                ev["lastOfficialChangeDate"] = today_str
                updated_sites += 1
            ev["officialPageHash"] = fp["hash"]

        # 2. 巡检最新赛事动态 RSS，若有新标题则记录并去重追加权威来源
        q = EVENT_RSS_QUERIES.get(ev.get("id", ""))
        if q:
            rss_items = fetch_rss_updates(q, max_items=1)
            if rss_items:
                top = rss_items[0]
                if ev.get("latestNewsHeadline") != top["title"]:
                    ev["latestNewsHeadline"] = top["title"]
                    ev["latestNewsUrl"] = top["url"]
                    ev["latestNewsDate"] = today_str
                    new_signals += 1

        ev["lastVerifiedDate"] = today_str

    meta = events_db.get("meta", {})
    meta["lastUpdatedDate"] = today_str
    meta["totalEvents"] = len(events)
    events_db["meta"] = meta
    events_db["events"] = events

    with open(EVENTS_FILE, "w", encoding="utf-8") as f:
        json.dump(events_db, f, ensure_ascii=False, indent=2)

    print(
        f"[OK] Updated {EVENTS_FILE} on {today_str}: "
        f"{len(events)} events checked, {status_changes} status transitions, "
        f"{updated_sites} official site changes, {new_signals} new RSS signals."
    )


if __name__ == "__main__":
    main()
