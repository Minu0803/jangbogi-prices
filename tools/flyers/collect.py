"""Local-only flyer experiment. Never writes the app price feed."""
import hashlib
import json
import re
import subprocess
from datetime import date, datetime
from pathlib import Path
from urllib.request import urlopen
from zoneinfo import ZoneInfo

import lotte
from lotte import lotte_rows
from gs import gs_rows

HERE = Path(__file__).resolve().parent
OUT = HERE.parents[1] / ".superpowers/flyers"
GS = "https://file.gsretail.me/t1.pdf"


def gs_period(lines):
    text = " ".join(i["text"] for i in lines)
    issued = re.search(r"전단\s*발행일\s*:?\s*(\d{4})년\s*(\d+)월\s*(\d+)일", text)
    if issued:
        start = date(*map(int, issued.groups()))
        for m, d, em, ed in re.findall(r"(\d+)/(\d+)\(.\)\s*~\s*(\d+)/(\d+)\(.\)", text):
            if (int(m), int(d)) == (start.month, start.day):
                end = date(start.year + (int(em) < start.month), int(em), int(ed))
                if 0 <= (end-start).days <= 14:
                    return start.isoformat(), end.isoformat()
    return None, None


def gs_data():
    with urlopen(GS, timeout=30) as response:
        pdf = response.read(30_000_001)
    if len(pdf) > 30_000_000 or not pdf.startswith(b"%PDF"):
        raise ValueError("Unexpected GS document")
    folder = OUT / hashlib.sha256(pdf).hexdigest()
    folder.mkdir(parents=True, exist_ok=True)
    source = folder / "gs.pdf"
    source.write_bytes(pdf)
    cache = folder / "readings-v2.json"
    swift = HERE / "ocr.swift"
    if not cache.exists() or cache.stat().st_mtime < swift.stat().st_mtime:
        raw = subprocess.check_output(["swift", str(swift), str(source)], timeout=420)
        pages = json.loads(raw)
        if not pages or not all(all(page) for page in pages):
            raise ValueError("Empty OCR page")
        cache.write_bytes(raw)
    pages = json.loads(cache.read_bytes())
    return gs_period(pages[0][0]), list(gs_rows(pages)), str(source)


def status(start, end, today):
    if not start or not end:
        return "unknown"
    return "in_period" if start <= today <= end else "outside_period"


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    today = datetime.now(ZoneInfo("Asia/Seoul")).date().isoformat()
    result = {"review_only": True, "checked": today, "errors": {}}
    for chain in ("lotte", "gs"):
        try:
            if chain == "lotte":
                data = lotte.collect()
                period = data["start"], data["end"]
                rows, source = list(lotte_rows(data)), data["images"]
            else:
                period, rows, source = gs_data()
            if not rows:
                raise ValueError("No price candidates")
            for row in rows:
                row["period_status"] = status(row["start"], row["end"], today)
            result[chain] = dict(source=source, period=period,
                                 flyer_status=status(*period, today), candidates=rows)
            print(chain, period, len(rows))
        except Exception as error:
            result["errors"][chain] = str(error)
    target = OUT / "review.json"
    temporary = target.with_suffix(".tmp")
    temporary.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    temporary.replace(target)
    print(target)
    if result["errors"]:
        raise SystemExit(result["errors"])


if __name__ == "__main__":
    main()
