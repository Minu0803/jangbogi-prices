"""Compare separate Vision readings in normalized page coordinates."""
import re


def amount(text):
    # Restrict matches to single amounts, excluding ranges and combined prices.
    m = re.fullmatch(r"[^\d가-힣/+%]{0,3}(\d{1,3}[.,:]?\d{3})(?:원|월|[^\d가-힣/+%]{0,2})", text)
    if m:
        value = int(re.sub(r"\D", "", m[1]))
        if value and value % 10 == 0:
            return value


def close(a, b):
    return abs(a["x"]-b["x"]) < .019 and abs(a["y"]-b["y"]) < .009


def label(lines, box):
    def distance(i):
        return abs(i["x"]-box["x"]) + abs(i["y"]-box["y"])

    nearby = sorted((i for i in lines if distance(i) < .105), key=distance)
    # Origin badges ("대표산지" above a place name) sit beside the price but never name it.
    badges = [i for i in nearby if "대표산지" in i["text"]]
    labels = [i for i in nearby if abs(i["x"]-box["x"]) < .043
              and not any(abs(i["x"]-b["x"]) < .02 and abs(i["y"]-b["y"]) < .015 for b in badges)
              and re.search("[가-힣]{2}", i["text"])
              and not re.search(r"할인|회원|카드|특가|증정|멤버십|[0-9],[0-9]|\+1|기간|행사|구매", i["text"])]
    if not labels:
        return None
    first = min(labels, key=lambda i: distance(i) - (.025 if "(" in i["text"] else 0))
    group = sorted((i for i in labels if abs(i["x"]-first["x"]) < .018
                    and abs(i["y"]-first["y"]) < .017), key=lambda i:i["y"])
    name = " ".join(dict.fromkeys(i["text"] for i in group))
    if name.startswith("[") or re.search(r"[가-힣] [가-힣]\d ", name):
        return None
    return name, nearby


def gs_rows(pages):
    for page, (full, tiles, numbers) in enumerate(pages, 1):
        yield from paired_rows(page, tiles, numbers)
        seen = []
        for box in numbers:
            price = amount(box["text"])
            if not price or box["h"] < .018 or any(close(box, b) for b in seen):
                continue
            # Both language settings can mistake the leading won sign for 2.
            # Abstain unless a currency symbol unambiguously precedes the digits.
            if str(price).startswith("2") and not box["text"].startswith("₩"):
                if price >= 20000 or not re.search(r"\d[.,:]\d{3}", box["text"]):
                    continue
            for lines in (tiles, full):
                def agrees(i):
                    if not close(i, box):
                        return False
                    text = i["text"]
                    if amount(text) == price:
                        return True
                    # Only resolve a spurious 2 with explicit ₩ in the other pass.
                    return (box["text"].startswith("₩") and text.startswith("2")
                            and amount(text[1:]) == price)

                match = next(filter(agrees, lines), None)
                if not match:
                    continue
                result = label(lines, match)
                if not result:
                    continue
                name, nearby = result
                qty = next((i["text"] for i in nearby if re.fullmatch(r"\d+(개|캔|팩|봉)", i["text"])
                            and abs(i["y"]-box["y"]) < .012), None)
                seen.append(box)
                yield dict(page=page, name=name, price=price, x=box["x"], y=box["y"],
                           quantity=qty, readings=[match["text"], box["text"]],
                           evidence=[i["text"] for i in nearby], start=None, end=None)
                break


def paired_rows(page, tiles, numbers):
    """Split two printed prices only when two aligned label lines mark the break."""
    seen = []
    for box in numbers:
        parts = box["text"].split("/")
        if len(parts) != 2 or box["h"] < .016 or any(close(box, b) for b in seen):
            continue
        prices = list(map(amount, parts))
        if not all(prices):
            continue
        for other in tiles:
            if not close(box, other) or other["text"].count("/") != 1:
                continue
            left, right = other["text"].split("/")
            if amount(right) != prices[1]:
                continue
            if amount(left) != prices[0]:
                # A leading z/2 is ambiguous. Skip the whole pair.
                continue
            labels = sorted((i for i in tiles if abs(i["x"]-other["x"]) < .02
                             and 0 < other["y"]-i["y"] < .032
                             and re.search("[가-힣]", i["text"])), key=lambda i:i["y"])
            texts = list(dict.fromkeys(i["text"] for i in labels))
            if len(texts) != 2 or not texts[1].endswith(")"):
                continue
            if not texts[0].endswith(")/"):
                continue
            seen.append(box)
            for name, price in zip(texts, prices):
                yield dict(page=page, name=name.rstrip("/"), price=price, x=box["x"],
                           y=box["y"], quantity=None, readings=[other["text"], box["text"]],
                           evidence=texts + [other["text"]], start=None, end=None)
            break
