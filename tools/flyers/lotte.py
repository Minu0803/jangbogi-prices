"""Collect the current flyer shown by the official Lotte Super leaflet page."""

import json
import re
from datetime import datetime
from urllib.request import Request, urlopen


API_URL = "https://www.lottemartgo.com/apis/fo/product/leaflet/plate/select"
MONEY = r"(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]{3,6})"
PAIR = re.compile(rf"(?<![\d,/~])({MONEY})원?\s*(→|할인 전 가격)\s*({MONEY})원")
# Badges and accepted cards printed before a name belong to the terms.
LABELS = re.compile(r"^(?:신상품NEW\s+)?(?:(?:[가-힣A-Z]+카드/)+[가-힣A-Z]+카드\s+)?")
PERIOD = re.compile(
    r"(?:[※▶]\s*)?(?:기간\s*:\s*)?"
    r"(\d{4}/\d{1,2}/\d{1,2})(?:\(.\))?\s*~\s*"
    r"(\d{4}/\d{1,2}/\d{1,2})(?:\(.\))?"
)
DAY = re.compile(r"^(\d{4})\s+(\d{1,2})/(\d{1,2})[월화수목금토일]\s+")
PLUS_ONE = re.compile(r"^(?:신상품NEW\s+)?(?:하나 더\s+)?1\s*\+\s*1\s+")
PERCENT = re.compile(
    r"(?:(?:L\.POINT|행사카드|\d+개\s*이상)\s+|^)"
    r"(100|[1-9]\d?)\s*%\s*할인\s+"
)
AMOUNT = re.compile(rf"^(?:가격할인|L\.POINT)\s+(?:{MONEY}|\d+[천백만])원\s+할인\s+")
# Require a product specification and a single amount. Ranges, price lists,
# and purchase tiers have different meanings and cannot use this grammar.
PRODUCT = re.compile(
    rf"(?P<name>[^※▶()]+\([^()]+\)(?:\s*\([^()]+\))*)"
    rf"(?:\s*각?\s*(?P<price>{MONEY})원)?"
)
PER_ITEM = re.compile(
    rf"\s+(?P<condition>\d+개\s*이상\s*구매\s*시\s*1개당\s*각?)\s*"
    rf"(?P<price>{MONEY})원\s+1개\s*구매\s*시\s*(?P<single>{MONEY})원$"
)


def collect(store="SUPER"):
    """Return a flyer from Lotte's public API: SUPER, HYPER (Lotte Mart) or MAXX."""
    request = Request(
        API_URL,
        data=json.dumps({"str_cd": "", "rst1": store, "is_group": "0"}).encode("utf-8"),
        headers={
            "User-Agent": "Jangbogi",
            "Content-Type": "application/json; charset=utf-8",
            "Origin": "https://www.mlotte.net",
            "Referer": "https://www.mlotte.net/",
            "x-ssp-channel": "1",
            "x-ssp-gateway-service-id": "PRODUCT",
        },
    )
    with urlopen(request, timeout=15) as response:
        payload = json.load(response)
    if payload["code"] != "S0000":
        raise RuntimeError(f"Lotte leaflet API returned {payload['code']}")

    flyers = payload["data"].get("plate_leaflet_list") or []
    # The official page opens the first result for each rst1.
    flyer = flyers[0] if flyers else {}
    pages = flyer.get("leaflet_img_list") or []
    start = flyer.get("post_start_dt")
    end = flyer.get("post_end_dt")
    return {
        "images": [page["img_url"] for page in pages if page.get("img_url")],
        "descriptions": [page.get("img_desc") or "" for page in pages],
        "start": datetime.fromisoformat(start).date().isoformat() if start else None,
        "end": datetime.fromisoformat(end).date().isoformat() if end else None,
    }


def _won(amount):
    return int(amount.replace(",", ""))


def _paired_price(line, pairs):
    if len(pairs) != 1:
        return None
    pair = pairs[0]
    before, after = _won(pair[1]), _won(pair[3])
    if pair[2] != "→":
        before, after = after, before
    if not 0 < after < before:
        return None

    prefix = line[:pair.start()].strip().removesuffix("비회원가").strip()
    name = re.split(r"제외\s+|할인\s+", prefix)[-1].strip()
    name = name[LABELS.match(name).end():]
    if not re.search("[가-힣]", name.split("(", 1)[0]) or re.search(r"[0-9]원|→", name):
        return None
    return dict(kind="price", name=name, price=after, regular=before,
                percent=round(100 * (before - after) / before, 1),
                condition=prefix[:-len(name)].strip())


def _product_offer(text):
    product, marker, notes = text.partition("※")
    product = product.strip()
    condition = ""
    kind = "price"
    percent = None
    promotion = PLUS_ONE.match(product)
    if promotion:
        kind = "plus_one"
    elif percentage := PERCENT.search(product):
        promotion = percentage
        kind = "percent"
        percent = int(percentage[1])
    else:
        promotion = AMOUNT.match(product)
    if promotion:
        condition = product[:promotion.end()].strip()
        product = product[promotion.end():]

    # A printed per-unit amount is valid only with its multi-buy requirement.
    per_item = PER_ITEM.search(product) if kind == "percent" else None
    if per_item:
        condition += " " + per_item["condition"].strip()
        product = product[:per_item.start()]
    match = PRODUCT.fullmatch(product)
    if not match or not re.search("[가-힣]", match["name"].split("(", 1)[0]):
        return None
    if re.search(r"\d\s*\+\s*\d|%|[0-9]원|쿠폰|구매\s*시", match["name"]):
        return None

    amount = per_item["price"] if per_item else match["price"]
    if amount is None and kind == "price":
        return None
    price = _won(amount) if amount else None
    if price == 0:
        return None
    if per_item and (match["price"] or price >= _won(per_item["single"])):
        return None

    if match["price"] and re.search(r"\)\s*각\s*$", product[:match.start("price")]):
        condition = " ".join(filter(None, (condition, "각")))
    name = match["name"].strip()
    if label := name[:LABELS.match(name).end()].strip():
        name = name[len(label):].strip()
        condition = " ".join(filter(None, (condition, label)))
    return dict(kind=kind, name=name, price=price, percent=percent,
                condition=" ".join(filter(None, (condition, (marker + notes).strip()))))


def lotte_rows(data):
    """Yield explicitly displayed prices and promotions from official descriptions."""
    for page, description in enumerate(data["descriptions"], 1):
        for line in description.splitlines():
            period = PERIOD.search(line)
            start = end = None
            offer = line.strip()
            if period:
                try:
                    start, end = (datetime.strptime(value, "%Y/%m/%d").date().isoformat()
                                  for value in period.groups())
                except ValueError:
                    start = end = None
                offer = (line[:period.start()] + " " + line[period.end():]).strip()
            elif day := DAY.match(offer):
                try:
                    start = end = datetime(*map(int, day.groups())).date().isoformat()
                except ValueError:
                    pass
                offer = offer[day.end():]

            pairs = list(PAIR.finditer(line))
            row = _paired_price(line, pairs) if pairs else _product_offer(offer)
            if row:
                if pairs:
                    tail = PERIOD.sub("", line[pairs[0].end():])
                    if notes := re.search(r"※.*", tail):
                        row["condition"] = " ".join(filter(None, (row["condition"], notes[0].strip())))
                yield dict(row, page=page, start=start, end=end, evidence=line)
