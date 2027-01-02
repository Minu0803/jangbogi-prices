import unittest

from collect import gs_period, gs_rows, lotte_rows, status


class FlyerTest(unittest.TestCase):
    def test_year_boundary(self):
        self.assertEqual(gs_period([{"text": "전단발행일:2026년 12월 30일 12/30(수)~1/5(화)"}]),
                         ("2026-12-30", "2027-01-05"))

    def test_no_assumed_period(self):
        self.assertEqual(gs_period([{"text": "1/1(금)~1/3(일)"}]), (None, None))
        self.assertEqual(status(None, None, "2027-01-02"), "unknown")

    def test_item_expiry_and_card(self):
        line = "행사카드 50% 할인 테스트(100g) 8,990원 할인 전 가격 17,980원 기간 2027/1/1(금)~2027/1/3(일)"
        row, = lotte_rows({"descriptions": [line]})
        self.assertEqual((row["price"], row["percent"]), (8990, 50))
        self.assertIn("행사카드", row["condition"])
        self.assertEqual(status(row["start"], row["end"], "2027-01-03"), "in_period")
        self.assertEqual(status(row["start"], row["end"], "2027-01-04"), "outside_period")

    def test_price_order_and_ambiguous(self):
        line = "상품 3,000원 → 2,000원"
        row, = lotte_rows({"descriptions": [line, line + line, "상품 300원 → 500원", "과일 1+1"]})
        self.assertEqual(row["price"], 2000)
        self.assertIsNone(row["end"])

    def test_ocr_candidate(self):
        def box(text, y):
            return dict(text=text, x=.2, y=y, h=.04)
        lines = [box("세일", .1), box("사과(7개)", .14), box("9,940원", .11)]
        row, = gs_rows([(lines, lines, [box("9,940", .11)])])
        self.assertEqual(row["name"], "사과(7개)")
        self.assertIsNone(row["end"])
