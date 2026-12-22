#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
AF1 赛事TV · 每日官网巡检与赛程实时同步脚本 (scripts/daily_events_updater.py)
1. 统一按 Asia/Shanghai (UTC+8) 解析各赛事与赛程阶段的开始日期、结束日期、待定日期（TBD）及跨年日期；
2. 独立计算「赛事/赛程状态」(upcoming / live / past / tbd) 与「直播/回放状态」(upcoming / live / replay / tbd)，
   严禁将赛事整体状态直接覆盖赋值给直播状态；
3. 巡检各赛事官方网站指纹与公开动态，支持 --today YYYY-MM-DD 与 --offline 参数用于回归测试。
"""
import argparse
import hashlib
import json
import os
import re
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone

CST = timezone(timedelta(hours=8))
DEFAULT_TIMEZONE = "Asia/Shanghai"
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

TBD_PATTERN = re.compile(r"(待定|未定|预计|tbd|tba|q[1-4]|春|夏|秋|冬|上半年|下半年)", re.IGNORECASE)


def fetch_page_fingerprint(url: str):
    """访问赛事官网获取轻量化页面指纹与标题，用于检测是否有新更新。"""
    if not url or not url.startswith(("http://", "https://")):
        return None
    try:
        req = urllib.request.Request(
            url,
            headers={"User-Agent": "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"},
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            if resp.status >= 400:
                return None
            raw = resp.read(65536)
            text = raw.decode("utf-8", errors="ignore")
            m = re.search(r"<title[^>]*>([\s\S]*?)</title>", text, re.IGNORECASE)
            title = re.sub(r"\s+", " ", m.group(1)).strip()[:120] if m else ""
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
        req = urllib.request.Request(
            url,
            headers={"User-Agent": "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"},
        )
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


def parse_stage_date_range(date_str: str, start_override: str = None, end_override: str = None, date_tbd: bool = False):
    """
    统一解析赛程开始/结束日期 (YYYY-MM-DD) 及是否为待定日期 (tbd)。
    支持：
    - 显式 startDate / endDate
    - 双完整日期跨年范围：2026-12-28 ~ 2027-01-03
    - 简写跨年范围：2026-12-28 ~ 01-03（自动识别跨年并把结束年份 +1）
    - 同年范围：2026-12-09 ~ 12-10
    - 单日：2026-12-08、2026-01-22 晚间
    - 待定/季度/预期：2027-Q1 预计、待定、TBD -> 返回 (None, None, True)
    """
    if date_tbd:
        return None, None, True
    if start_override and re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(start_override).strip()):
        s_clean = str(start_override).strip()
        e_clean = str(end_override).strip() if (end_override and re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(end_override).strip())) else s_clean
        return s_clean, e_clean, False

    raw = str(date_str or "").strip()
    if not raw or TBD_PATTERN.search(raw):
        # 若同时包含明确日期（极少数如“2026-12-09 预计”），仍视为待定或需人工核对
        return None, None, True

    m_full = re.findall(r"(\d{4}-\d{2}-\d{2})", raw)
    if len(m_full) >= 2:
        return m_full[0], m_full[1], False
    if len(m_full) == 1:
        start = m_full[0]
        m_end_md = re.search(r"[~～至\-—–]\s*(\d{1,2})-(\d{1,2})\b", raw[raw.find(start) + len(start):])
        if m_end_md:
            end_mm = int(m_end_md.group(1))
            end_dd = int(m_end_md.group(2))
            start_yr = int(start[:4])
            start_mm = int(start[5:7])
            start_dd = int(start[8:10])
            end_yr = start_yr + 1 if (end_mm, end_dd) < (start_mm, start_dd) else start_yr
            return start, f"{end_yr:04d}-{end_mm:02d}-{end_dd:02d}", False
        return start, start, False

    return None, None, True


def compute_stream_status(ev: dict, today_str: str) -> str:
    """独立计算直播/回放通道状态（upcoming / live / replay / tbd），不直接复制赛事状态。"""
    stream = ev.get("stream")
    if not isinstance(stream, dict):
        return "tbd"

    sched_text = str(stream.get("scheduledDate") or "").strip()
    title_text = str(stream.get("title") or "")
    dur_text = str(stream.get("duration") or "")
    combined = f"{sched_text} {title_text} {dur_text}"

    # 若流信息明确标记回看/已完赛
    if any(k in combined for k in ("回看", "回放", "已完赛", "录像")):
        return "replay"

    # 若流自身有明确日期范围，则按流日期独立判断
    s_start, s_end, s_tbd = parse_stage_date_range(
        sched_text,
        stream.get("startDate"),
        stream.get("endDate"),
        bool(stream.get("dateTbd")),
    )
    if not s_tbd and s_start and s_end:
        # 若该流对应的是多日赛程中的某阶段（例如 WDRC 12-09 开播，12-12 完赛），对齐其关联阶段的结束日
        matched_end = s_end
        for sc in ev.get("schedules", []):
            if sc.get("startDate") and sc.get("endDate"):
                if sc["startDate"] <= s_start <= sc["endDate"]:
                    if sc["endDate"] > matched_end:
                        matched_end = sc["endDate"]
        if today_str > matched_end:
            return "replay"
        if s_start <= today_str <= matched_end:
            return "live"
        return "upcoming"

    # 流日期未定档时，根据是否存在进行中或已完赛的有日期赛程来判断
    statuses = [sc.get("status") for sc in ev.get("schedules", [])]
    if "live" in statuses:
        return "live"
    if "upcoming" in statuses:
        return "upcoming"
    if "past" in statuses and "tbd" not in statuses:
        return "replay"
    return "tbd"


def refresh_schedule_statuses(ev: dict, today_str: str) -> bool:
    """根据当日北京时间 (UTC+8) 自动更新赛程、赛事整体状态与直播/回放状态。"""
    changed = False
    schedules = ev.get("schedules", [])
    for sc in schedules:
        start_d, end_d, is_tbd = parse_stage_date_range(
            sc.get("date", ""),
            sc.get("startDate"),
            sc.get("endDate"),
            bool(sc.get("dateTbd")),
        )
        if sc.get("timezone") != DEFAULT_TIMEZONE:
            sc["timezone"] = DEFAULT_TIMEZONE
            changed = True
        if sc.get("dateTbd") != is_tbd:
            sc["dateTbd"] = is_tbd
            changed = True
        if sc.get("startDate") != start_d:
            sc["startDate"] = start_d
            changed = True
        if sc.get("endDate") != end_d:
            sc["endDate"] = end_d
            changed = True

        if is_tbd or not start_d or not end_d:
            new_st = "tbd"
        elif today_str > end_d:
            new_st = "past"
        elif start_d <= today_str <= end_d:
            new_st = "live"
        else:
            new_st = "upcoming"

        if sc.get("status") != new_st:
            sc["status"] = new_st
            changed = True

    statuses = [s.get("status") for s in schedules]
    if "live" in statuses:
        ev_status = "live"
    elif "upcoming" in statuses:
        ev_status = "upcoming"
    elif "tbd" in statuses and "past" not in statuses:
        ev_status = "tbd"
    elif "past" in statuses:
        ev_status = "past"
    else:
        ev_status = "tbd"

    if ev.get("status") != ev_status:
        ev["status"] = ev_status
        changed = True

    if isinstance(ev.get("stream"), dict):
        new_stream_status = compute_stream_status(ev, today_str)
        if ev["stream"].get("status") != new_stream_status:
            ev["stream"]["status"] = new_stream_status
            changed = True
        if new_stream_status == "replay" and ev["stream"].get("duration") == "即将开播":
            ev["stream"]["duration"] = "赛后回看"
            changed = True

    return changed


def main():
    parser = argparse.ArgumentParser(description="AF1 Events TV daily schedule & status updater")
    parser.add_argument("--today", help="Override current date (YYYY-MM-DD, Asia/Shanghai) for testing")
    parser.add_argument("--offline", action="store_true", help="Skip external HTTP/RSS checks")
    args = parser.parse_args()

    now_cst = datetime.now(CST)
    today_str = args.today.strip() if args.today else now_cst.strftime("%Y-%m-%d")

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

        if not args.offline:
            fp = fetch_page_fingerprint(ev.get("officialUrl", ""))
            if fp:
                prev_hash = ev.get("officialPageHash")
                if prev_hash and prev_hash != fp["hash"]:
                    ev["lastOfficialChangeDate"] = today_str
                    updated_sites += 1
                ev["officialPageHash"] = fp["hash"]
                ev["lastVerifiedDate"] = today_str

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

    meta = events_db.get("meta", {})
    meta["lastUpdatedDate"] = today_str
    meta["timezone"] = DEFAULT_TIMEZONE
    meta["totalEvents"] = len(events)
    events_db["meta"] = meta
    events_db["events"] = events

    with open(EVENTS_FILE, "w", encoding="utf-8") as f:
        json.dump(events_db, f, ensure_ascii=False, indent=2)

    print(
        f"[OK] Updated {EVENTS_FILE} on {today_str} ({DEFAULT_TIMEZONE}): "
        f"{len(events)} events checked, {status_changes} status transitions, "
        f"{updated_sites} official site changes, {new_signals} new RSS signals."
    )


if __name__ == "__main__":
    main()
