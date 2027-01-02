import unittest

from lotte_positions import positions


def box(text, x=.10, y=.20, w=.18, h=.015):
    return dict(text=text, x=x, y=y, w=w, h=h, confidence=.95)


def flyer(*descriptions):
    return dict(descriptions=descriptions, start="2026-12-31", end="2027-01-06")


class LottePositionsTest(unittest.TestCase):
    def test_matches_same_page_wrapped_label_and_preserves_official_offer(self):
        line = (
            "행사카드 50% 할인 롯데카드 ※KB국민BC카드 제외 "
            "1등급 한우 등심(100g) 8,990원 할인 전 가격 17,980원 "
            "▶기간 : 2027/1/1(금)~2027/1/3(일) ※1인 2팩 한정"
        )
        pages = [
            [box("1등급 한우 등심(100g)")],
            [box("17,980원", y=.26), box("등심(100g)", y=.22),
             box("8,999원", x=.7), box("1등급 한우")],
        ]
        self.assertEqual(positions(flyer("", line), pages, "2027-01-02"), [
            dict(page=1, name="1등급 한우 등심(100g)", price=8990,
                 terms="행사카드 50% 할인 롯데카드 ※KB국민BC카드 제외 ※1인 2팩 한정",
                 x=.10, y=.20, start="2027-01-01", end="2027-01-03"),
        ])

    def test_single_day_and_default_dates_exclude_expired_and_unpriced(self):
        data = flyer("\n".join([
            "2027 1/1금 당근(봉) 2,990원",
            "2027 1/2토 파프리카(개/국산) 1,290원",
            "하나 더 1+1 하겐다즈(파인트)",
            "하나 더 1+1 요거톡(2종) 3,290원 ※교차구매 가능",
            "호빵(상품별 규격 상이) 5,190~9,490원",
        ]))
        pages = [[box("당근", y=.1), box("파프리카"), box("하겐다즈", y=.3),
                  box("요거톡", y=.4), box("호빵", y=.5), box("5,190원", y=.54)]]
        self.assertEqual(positions(data, pages, "2027-01-02"), [
            dict(page=0, name="파프리카(개/국산)", price=1290, terms="",
                 x=.10, y=.20, start="2027-01-02", end="2027-01-02"),
            dict(page=0, name="요거톡(2종)", price=3290, terms="하나 더 1+1 ※교차구매 가능",
                 x=.10, y=.40, start="2026-12-31", end="2027-01-06"),
        ])

    def test_ambiguous_product_locations_and_conflicting_offers_are_skipped(self):
        data = flyer("꿀유자차(1kg) 5,490원\n체다 슬라이스(270g) 5,990원\n"
                     "L.POINT 1천원 할인 체다 슬라이스(270g) 4,990원\n"
                     "제주 감자(1kg) 4,990원")
        pages = [[box("꿀유자차(1kg)"), box("꿀유자차(1kg)", x=.60),
                  box("체다 슬라이스(270g)", y=.40),
                  box("감자", y=.60), box("제주", x=.50, y=.58)]]
        self.assertEqual(positions(data, pages, "2027-01-02"), [])

    def test_spec_resolves_variants_and_rejects_contradictory_label(self):
        data = flyer("제주 감자(1kg) 4,990원\n제주 감자(2kg) 7,990원\n"
                     "훈제오리(500g) 8,990원")
        pages = [[box("제주 감자 (1 kg)"), box("제주 감자(2kg)", x=.5),
                  box("훈제오리", y=.4), box("(300g)", y=.416)]]
        rows = positions(data, pages, "2027-01-02")
        self.assertEqual([(row["x"], row["price"]) for row in rows], [(.10, 4990), (.50, 7990)])

    def test_qualified_unit_price_and_offer_period_outlasting_flyer(self):
        data = flyer(
            "2개 이상 50% 할인 크리넥스(30m×30롤) 2개 이상 구매시 1개당 각15,450원 "
            "1개 구매시 30,900원 ※기간 : 2026/12/31(목)~2027/1/13(수)"
        )
        pages = [[box("크리넥스(30mx30롤)"), box("30,900원", y=.25)]]
        self.assertEqual(positions(data, pages, "2027-01-07"), [
            dict(page=0, name="크리넥스(30m×30롤)", price=15450,
                 terms="2개 이상 50% 할인 2개 이상 구매시 1개당 각",
                 x=.10, y=.20, start="2026-12-31", end="2027-01-13"),
        ])

    def test_paired_price_keeps_inline_purchase_limit_and_day(self):
        data = flyer("2027 1/2토 파프리카(개) 1,990원 → 1,290원 1인 2개 한정")
        rows = positions(data, [[box("파프리카(개)")]], "2027-01-02")
        self.assertEqual([(row["name"], row["terms"], row["end"]) for row in rows],
                         [("파프리카(개)", "1인 2개 한정", "2027-01-02")])
