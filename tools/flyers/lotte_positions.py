"""Locate explicitly priced Lotte offers on the corresponding flyer image."""

import re
import unicodedata
from collections import defaultdict
from datetime import date

from lotte import DAY, MONEY, PAIR, PERIOD, lotte_rows


def _key(text):
    text = unicodedata.normalize("NFKC", text).casefold().replace("×", "x")
    return "".join(character for character in text if character.isalnum() or character in "+/")


def _label(text):
    text = unicodedata.normalize("NFKC", text)
    text = re.split(r"※|▶|(?<![\d,])(?:각\s*)?" + MONEY + r"\s*원", text, maxsplit=1)[0]
    text = re.sub(r"^롯데슈퍼\s*단독\s*", "", text.strip())
    name, _, specification = text.partition("(")
    # Use each complete parenthesis group. A wrapped or truncated group alone
    # provides no specification evidence.
    specification = re.findall(r"\(([^()]*)\)", "(" + specification)
    return _key(name), tuple(map(_key, specification))


def _below(upper, lower):
    gap = lower["y"] - upper["y"] - upper["h"]
    centered = abs(upper["x"] + upper["w"] / 2 - lower["x"] - lower["w"] / 2)
    return (lower["y"] > upper["y"] and -.008 <= gap <= .013
            and (abs(upper["x"] - lower["x"]) <= .025 or centered <= .028))


def _labels(boxes, names):
    by_name = defaultdict(dict)
    boxes = sorted(boxes, key=lambda box: box["y"])

    def add(parts, first, remaining):
        name, spec = _label(" ".join(box["text"] for box in parts))
        if name in names:
            point = float(first["x"]), float(first["y"])
            by_name[name].setdefault(point, set()).add(spec)
        if remaining:
            last = parts[-1]
            for box in boxes:
                if box["y"] > last["y"] + last["h"] + .013:
                    break
                if _below(last, box):
                    add([*parts, box], first, remaining - 1)

    for box in boxes:
        if _label(box["text"])[0]:
            add([box], box, 3)
    return by_name


def _terms(row):
    condition = PERIOD.sub("", DAY.sub("", row["condition"])).strip()
    pair = PAIR.search(row["evidence"])
    if pair:
        tail = PERIOD.sub("", row["evidence"][pair.end():]).split("※", 1)[0].strip()
        if tail:
            condition = " ".join(filter(None, (condition, tail)))
    return condition


def positions(data, pages, today):
    """Return page-local OCR anchors with amounts and terms from official text."""
    if "images" in data and len(data["images"]) != len(data["descriptions"]):
        return []
    today = date.fromisoformat(today)
    offers_by_page = defaultdict(lambda: defaultdict(dict))
    for row in lotte_rows(data):
        page = row["page"] - 1
        if page >= len(pages):
            continue
        official_name = PERIOD.sub("", DAY.sub("", row["name"])).strip()
        name, spec = _label(official_name)
        if name:
            terms = _terms(row)
            start = row["start"] or data.get("start")
            end = row["end"] or data.get("end")
            invalid_period = not row["start"] and (
                PERIOD.search(row["evidence"]) or DAY.match(row["evidence"].strip())
            )
            offer = (spec, official_name, row["price"], terms, start, end, bool(invalid_period))
            offers_by_page[page][name][offer] = None

    result = []
    for page, offers_by_name in offers_by_page.items():
        anchors = _labels(pages[page], offers_by_name)
        for name, offers in offers_by_name.items():
            locations = anchors.get(name, {})
            for spec, official_name, price, terms, start, end, invalid_period in offers:
                if not price or not start or not end or invalid_period:
                    continue
                start_date, end_date = date.fromisoformat(start), date.fromisoformat(end)
                if end_date < max(start_date, today):
                    continue
                if sum(other[0] == spec for other in offers) != 1:
                    continue
                matches = [point for point, specs in locations.items() if spec and spec in specs]
                if not matches and len(offers) == 1:
                    # An empty reading is usable when no specification was read
                    # at that point and the name has only one official meaning.
                    matches = [point for point, specs in locations.items() if specs == {()}]
                if len(matches) == 1:
                    x, y = matches[0]
                    result.append(dict(page=page, name=official_name, price=price,
                                       terms=terms, x=x, y=y, start=start, end=end))
    return result
