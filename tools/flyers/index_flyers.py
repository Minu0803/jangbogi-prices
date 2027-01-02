"""Generate a compact edition-bound index. Keep the actual flyers and OCR local."""
import argparse
import hashlib
import json
import re
import subprocess
from datetime import datetime, date
from pathlib import Path
from urllib.request import urlopen
from zoneinfo import ZoneInfo

import lotte
from collect import HERE, OUT, gs_data


def gs_point(spread, x, y):
    """PdfRenderer displays each spread's right panel first."""
    right = x >= .5
    return (spread - 1) * 2 + (0 if right else 1), 2 * x - int(right), y


def gs_positions(rows, pages, start, end):
    for row in rows:
        # Reject split lines, OCR repairs, short captions and conflicting nearby dates.
        name = row["name"].strip()
        if len(name) > 44 or not re.search(r"[가-힣]{2}", name) or name.count("(") != name.count(")"):
            continue
        if any("/" in text for text in row["readings"]):
            continue
        if any(re.search(r"\d{1,2}/\d{1,2}\s*\(", text) for text in row["evidence"]):
            continue
        full, tiles, numeric = pages[row["page"] - 1]
        price = next(box for box in numeric if box["x"] == row["x"] and box["y"] == row["y"])
        # Verify that a product token is read in both full-page and tiled recognition.
        def nearby(lines):
            return " ".join(b["text"] for b in lines if abs(b["x"] - price["x"]) < .05
                            and abs(b["y"] - price["y"]) < .08)
        tokens = re.findall(r"[가-힣]{2,}", name.split("(")[0])
        if not tokens or not all(tokens[-1] in nearby(lines) for lines in (full, tiles)):
            continue
        page, x, y = gs_point(row["page"], price["x"] + price["w"]/2, price["y"] + price["h"]/2)
        if not .02 < x < .98 or not 0 < y < 1:
            continue
        terms = (row["quantity"] + " · " if row["quantity"] else "") + "전단에서 적용 조건 확인"
        yield dict(page=page, name=name, price=row["price"], terms=terms, x=round(x, 4),
                   y=round(y, 4), start=start, end=end)


def gs_edition(today):
    (start, end), rows, source = gs_data()
    pages = json.loads(Path(source).with_name("readings-v2.json").read_bytes())
    return dict(id=Path(source).parent.name, pages=len(pages)*2, start=start, end=end,
                offers=list(gs_positions(rows, pages, start, end)))


def lotte_edition(today):
    from lotte_positions import positions
    print("Requesting Lotte Super metadata", flush=True)
    data = lotte.collect()
    print("Reading Lotte Super pages", flush=True)
    urls = data["images"]
    if not 1 <= len(urls) <= 64 or len(urls) != len(data["descriptions"]):
        raise ValueError("Missing Lotte pages")
    folder = OUT / hashlib.sha256(json.dumps(urls).encode()).hexdigest()
    folder.mkdir(parents=True, exist_ok=True)
    images = []
    for url in urls:
        if not re.fullmatch(r"https://lottemartgo-prod-bucket\.s3\.ap-northeast-2\.amazonaws\.com/leaflet/[a-zA-Z0-9_-]+\.jpg", url):
            raise ValueError("Unexpected flyer host or path")
        target = folder / Path(url).name
        if not target.exists():
            with urlopen(url, timeout=30) as response:
                raw = response.read(16_000_001)
            if not raw.startswith(b"\xff\xd8") or len(raw) > 16_000_000:
                raise ValueError("Invalid flyer image")
            target.write_bytes(raw)
        images.append(target)
    cache = folder / "lotte-lines.json"
    if not cache.exists() or cache.stat().st_mtime < (HERE / "ocr.swift").stat().st_mtime:
        raw = subprocess.check_output(["swift", str(HERE / "ocr.swift"), "--images", *images], timeout=420)
        if len(json.loads(raw)) != len(images):
            raise ValueError("Incomplete Lotte recognition")
        cache.write_bytes(raw)
    pages = json.loads(cache.read_bytes())
    return dict(id=images[0].name, pages=len(pages), files=[path.name for path in images], start=data["start"], end=data["end"],
                offers=list(positions(data, pages, today)))


def generate(target, today, chains=("gsfresh", "lottesuper")):
    previous = json.loads(target.read_bytes())["editions"] if target.exists() else []
    editions, errors = [], []
    for chain, collect in (("gsfresh", gs_edition), ("lottesuper", lotte_edition)):
        if chain not in chains:
            # Collected elsewhere. Keep its published edition until it expires.
            editions.extend(e for e in previous if e["chain"] == chain and e["start"] <= today <= e["end"])
            continue
        try:
            edition = collect(today)
            start, end = edition["start"], edition["end"]
            if not start or not end or not start <= today <= end or not edition["offers"]:
                raise ValueError("No active edition with reliable positions")
            if (date.fromisoformat(end) - date.fromisoformat(start)).days > 31:
                raise ValueError("Unexpected period")
            edition["chain"] = chain
            editions.append(edition)
            print(chain, start, end, len(edition["offers"]))
        except Exception as exc:
            errors.append(f"{chain}: {exc}")
            editions.extend(e for e in previous if e["chain"] == chain and e["start"] <= today <= e["end"])
    if editions:
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(dict(v=1, editions=editions), ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if errors:
        raise SystemExit("\n".join(errors))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path, nargs="?", default=OUT / "flyers.json")
    parser.add_argument("--chain", action="append", choices=("gsfresh", "lottesuper"),
                        help="collect only this chain and keep the other's active edition")
    args = parser.parse_args()
    generate(args.output, datetime.now(ZoneInfo("Asia/Seoul")).date().isoformat(),
             args.chain or ("gsfresh", "lottesuper"))
