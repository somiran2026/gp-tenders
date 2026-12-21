#!/usr/bin/env python3
"""
Collect all active Zilla Parishad tenders (District > Block > Gram Panchayat)
from the public "latest active tenders - organisation wise" feed of the
West Bengal eProcurement portal (https://tenders.wb.gov.in), and save them as
small JSON files for the GP Tender Finder app.

The feed is the portal's own public page for organisation-wise listings
(no login, no CAPTCHA). It returns at most 50 tenders per request, so the
collector pages through the list slowly and politely.

Output (folder given by --out, default ../data):
  index.json            districts -> blocks -> GP counts, update time
  d/<district>.json     tenders of one district

Run:  python collect_wb_tenders.py            (writes ../data)
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import sys
import time
from pathlib import Path

import requests

FEED = "https://tenders.wb.gov.in/nggepnic_home_service/home/front-end-latest-active-tenders-orgwise"
HOME = "https://tenders.wb.gov.in/nggepnic/"
ORG = "Zilla Parishad"
PAGE = 50            # the largest page size the feed accepts
PAUSE = 0.8          # seconds between requests - be gentle with the portal
IST = dt.timezone(dt.timedelta(hours=5, minutes=30))
DISTRICT_LEVEL = "DISTRICT LEVEL"


def slug(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")


def nice_district(s: str) -> str:
    s = re.sub(r"\s+", " ", s).strip()
    return s.title() if s.isupper() else s          # "PURBA BARDHAMAN" -> "Purba Bardhaman"


def fetch_pass(session: requests.Session) -> tuple[list[dict], int]:
    """One read of the whole list. The portal orders tenders by publish time and returns
    tenders with the same publish time in random order, so one pass misses some."""
    rows, offset, total = [], 0, None
    while True:
        body = {"limit": str(PAGE), "offset": offset, "isCountRequest": offset == 0, "org": ORG}
        for attempt in range(5):
            try:
                r = session.post(FEED, json=body, timeout=60)
                r.raise_for_status()
                data = r.json()
                break
            except Exception as exc:  # network hiccup: wait and retry
                if attempt == 4:
                    raise RuntimeError(f"Feed failed at offset {offset}: {exc}")
                time.sleep(5 * (attempt + 1))
        if offset == 0:
            total = int(data.get("tendersCount") or 0)
            print(f"Portal reports {total} active Zilla Parishad tenders", flush=True)
        batch = data.get("frontEndLatestActiveTendersList") or []
        if not batch:
            break
        rows.extend(batch)
        offset += PAGE
        if offset % 2500 == 0:
            print(f"  {offset} read...", flush=True)
        if total is not None and offset >= total:
            break
        time.sleep(PAUSE)
    return rows, total or len(rows)


MAX_PASSES = 3
ENOUGH = 0.995       # stop early when this share of the portal's count is collected


def fetch_all(session: requests.Session) -> tuple[dict, int]:
    found: dict[str, dict] = {}
    total = 0
    for p in range(1, MAX_PASSES + 1):
        rows, total = fetch_pass(session)
        before = len(found)
        for t in rows:
            tid = (t.get("tenderId") or "").strip()
            if tid:
                found[tid] = t
        print(f"Pass {p}: {len(found)} unique of {total} (+{len(found) - before})", flush=True)
        if total and len(found) >= total * ENOUGH:
            break
    return found, total


def split_chain(chain: str) -> tuple[str, str, str]:
    """'Zilla Parishad||Zilla Parishad||Paschim Midnapore||PINGLA||KUSUMDA' -> district, block, gp."""
    parts = [re.sub(r"\s+", " ", p).strip() for p in (chain or "").split("||") if p.strip()]
    district = parts[2] if len(parts) > 2 else "Unknown"
    if len(parts) >= 5:
        block, gp = parts[3].upper(), " / ".join(parts[4:]).upper()
    elif len(parts) == 4:
        block, gp = parts[3].upper(), parts[3].upper() + " (Block / Samiti)"
    else:
        block, gp = DISTRICT_LEVEL, "ZILLA PARISHAD (District level)"
    return district, block, gp


MON = {m: i for i, m in enumerate(["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"], 1)}
MAX_MISSES = 4       # drop a carried tender if it was not seen in this many runs in a row


def closing_time(text: str) -> dt.datetime | None:
    m = re.match(r"(\d{1,2})-([A-Za-z]{3})-(\d{4})\s+(\d{1,2}):(\d{2})\s*(AM|PM)", text or "")
    if not m:
        return None
    h = int(m[4]) % 12 + (12 if m[6].upper() == "PM" else 0)
    return dt.datetime(int(m[3]), MON[m[2].lower()], int(m[1]), h, int(m[5]), tzinfo=IST)


def clean(s: str) -> str:
    return re.sub(r"\s+", " ", s or "").strip()


def load_previous(out: Path) -> dict[str, list]:
    """Tenders from the last run, so ones missed by this run's random paging are kept
    (an active tender stays on the portal until its closing time)."""
    prev = {}
    for f in (out / "d").glob("*.json") if (out / "d").exists() else []:
        try:
            data = json.loads(f.read_text(encoding="utf-8"))
            for r in data.get("tenders", []):
                prev[r[0]] = (data.get("district") or "", r)
        except Exception:
            continue
    return prev


def build(found: dict, total: int, out: Path) -> None:
    now = dt.datetime.now(IST)
    districts: dict[str, dict] = {}
    seen = set()

    def add(dname: str, row: list) -> None:
        d = districts.setdefault(dname.upper(), {"name": nice_district(dname), "tenders": []})
        d["tenders"].append(row)

    for tid, t in found.items():
        dname, block, gp = split_chain(t.get("orgDept", ""))
        seen.add(tid)
        add(dname, [tid, clean(t.get("tenderTitle")), clean(t.get("tenderRefNo")), clean(t.get("publishDate")),
                    clean(t.get("closingDate")), clean(t.get("openingDate")), block, gp, 0])
    carried = 0
    for tid, (dname, r) in load_previous(out).items():
        if tid in seen:
            continue
        ct = closing_time(r[4])
        misses = (r[8] if len(r) > 8 else 0) + 1
        if ct and ct > now and misses < MAX_MISSES:
            add(dname, r[:8] + [misses])
            seen.add(tid)
            carried += 1
    print(f"Kept {carried} still-open tenders from the previous run that this run did not see")

    out.mkdir(parents=True, exist_ok=True)
    (out / "d").mkdir(exist_ok=True)
    for old in (out / "d").glob("*.json"):
        old.unlink()
    index = {"updated": now.isoformat(timespec="seconds"), "source": "tenders.wb.gov.in",
             "org": ORG, "portalCount": total, "count": len(seen), "seenThisRun": len(found), "districts": []}
    fields = ["tenderId", "title", "ref", "published", "closing", "opening", "block", "gp", "missedRuns"]
    for key in sorted(districts, key=lambda k: districts[k]["name"]):
        d = districts[key]
        blocks: dict[str, dict] = {}
        for r in d["tenders"]:
            b = blocks.setdefault(r[6], {"name": r[6], "count": 0, "gps": {}})
            b["count"] += 1
            b["gps"][r[7]] = b["gps"].get(r[7], 0) + 1
        s = slug(d["name"])
        index["districts"].append({"name": d["name"], "slug": s, "count": len(d["tenders"]),
                                   "blocks": sorted(blocks.values(), key=lambda b: (b["name"] == DISTRICT_LEVEL, b["name"]))})
        (out / "d" / f"{s}.json").write_text(json.dumps({"updated": index["updated"], "district": d["name"],
                                                          "fields": fields, "tenders": d["tenders"]},
                                                         ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    (out / "index.json").write_text(json.dumps(index, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"Saved {len(seen)} tenders ({len(found)} seen now, portal says {total}) in {len(districts)} districts to {out}")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(Path(__file__).resolve().parent / "data"))
    a = ap.parse_args()
    s = requests.Session()
    s.headers.update({"User-Agent": "Mozilla/5.0 (GP Tender Finder; public tender list)",
                      "Accept": "application/json, text/plain, */*", "Origin": "https://tenders.wb.gov.in",
                      "Referer": HOME})
    try:
        s.get(HOME, timeout=60)
    except Exception:
        pass
    found, total = fetch_all(s)
    if not found:
        sys.exit("No tenders received - keeping the old data.")
    if total and len(found) < total * 0.6:
        sys.exit(f"Only {len(found)} of {total} tenders received - keeping the old data.")
    build(found, total, Path(a.out))


if __name__ == "__main__":
    main()
