import unittest

from gs import gs_rows


def box(text, x=.2, y=.3):
    return dict(text=text, x=x, y=y, h=.025)


class GSReads(unittest.TestCase):
    def test_disagreement_and_currency_glyph(self):
        full = [box("꿀호떡", y=.28), box("24,480원")]
        numbers = [box("·4,480₴")]
        self.assertFalse(list(gs_rows([(full, [], numbers)])))
        row, = gs_rows([(full, [full[0], box("=4,480원")], numbers)])
        self.assertEqual(row["price"], 4480)

    def test_duplicate_tiles_and_bundle(self):
        tiles = [box("아이스크림", y=.27), box("9개", x=.18), box("9,900원")]
        numbers = [box("9,900₩"), box("9,900", x=.201)]
        row, = gs_rows([([], tiles * 2, numbers)])
        self.assertEqual((row["quantity"], row["price"]), ("9개", 9900))

    def test_false_leading_digit(self):
        full = [box("커피믹스", y=.28), box("232,800원")]
        row, = gs_rows([(full, [], [box("₩32,800₩")])])
        self.assertEqual(row["price"], 32800)
        self.assertFalse(list(gs_rows([(full, [], [box("32,800")])])))

    def test_no_cross_column_or_ambiguous_amount(self):
        lines = [box("라면", y=.28), box("29,900원"), box("9,900원", x=.6)]
        self.assertFalse(list(gs_rows([(lines, [], lines)])))

    def test_split_only_aligned_pair(self):
        labels = [box("무(개)/", y=.276), box("배추(봉)", y=.288)]
        numbers = [box("1.480/2.480₩")]
        tiles = labels + [box("1,480/2,480원")]
        rows = list(gs_rows([([], tiles * 2, numbers * 2)]))
        self.assertEqual([(r["name"], r["price"]) for r in rows],
                         [("무(개)", 1480), ("배추(봉)", 2480)])
        self.assertFalse(list(gs_rows([([], tiles[1:], numbers)])))
        self.assertFalse(list(gs_rows([([], tiles, [box("21,480/2,480")])])))

    def test_origin_badge_is_not_a_product_name(self):
        tiles = [box("대표산지", x=.19, y=.27), box("거창", x=.192, y=.279),
                 box("9,940원"), box("농가돕기 큰사과(7개)", y=.34)]
        row, = gs_rows([([], tiles, [box("9,940")])])
        self.assertEqual(row["name"], "농가돕기 큰사과(7개)")
