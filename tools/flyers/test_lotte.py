import unittest

from lotte import lotte_rows


class LotteRowsTest(unittest.TestCase):
    def test_existing_price_pair(self):
        line = ('행사카드 50% 할인 한우 등심(100g) 8,990원 할인 전 가격 17,980원 '
                '▶기간 : 2027/1/1(금)~2027/1/3(일)')
        row, = lotte_rows({'descriptions': ['', line]})
        self.assertEqual(row, dict(kind='price', page=2, name='한우 등심(100g)',
                                   price=8990, regular=17980, percent=50,
                                   condition='행사카드 50% 할인', evidence=line,
                                   start='2027-01-01', end='2027-01-03'))

    def test_single_prices_distinguish_discount_and_item_dates(self):
        lines = ['가격할인 4,990원 할인 서울 체다 슬라이스(270g) 5,990원',
                 '2027 1/2토 파프리카(개/국산) 1,290원',
                 '청양초/깐풍 닭강정(팩) 각3,990원']
        discount, one_day, each = lotte_rows({'descriptions': ['\n'.join(lines)],
                                             'start': '2026-12-31', 'end': '2027-01-06'})
        self.assertEqual((discount['price'], discount['condition']), (5990, '가격할인 4,990원 할인'))
        self.assertIsNone(discount['end'])
        self.assertEqual((one_day['name'], one_day['start'], one_day['end']),
                         ('파프리카(개/국산)', '2027-01-02', '2027-01-02'))
        self.assertEqual((each['price'], each['condition']), (3990, '각'))

    def test_plus_one_with_and_without_printed_price(self):
        lines = ['하나 더 1+1 하겐다즈 파인트 11종(상품별 규격 상이) '
                 '※기간 : 2026/12/31(목)~2027/1/6(수) ※교차구매 가능',
                 '하나 더 1+1 요거톡 2종(상품별 규격 상이) 3,290원 ※교차구매 가능']
        unpriced, priced = lotte_rows({'descriptions': lines})
        self.assertEqual((unpriced['kind'], unpriced['price'], unpriced['end']),
                         ('plus_one', None, '2027-01-06'))
        self.assertEqual((priced['kind'], priced['price'], priced['start']), ('plus_one', 3290, None))
        self.assertIn('교차구매 가능', priced['condition'])
        self.assertEqual(unpriced['evidence'], lines[0])

    def test_percentage_with_alternate_period_and_per_item_pricing(self):
        lines = ['L.POINT 40% 할인 떡국용 국거리(100g) '
                 '▶기간 : 2026/12/31(목)~2027/1/1(금) ※기간 외 20% L.POINT 할인',
                 '2개 이상 50% 할인 크리넥스(30m×30롤) 2개 이상 구매시 1개당 각15,450원 '
                 '1개 구매시 30,900원 ※기간 : 2026/12/31(목)~2027/1/3(일)']
        loyalty, quantity = lotte_rows({'descriptions': lines})
        self.assertEqual((loyalty['kind'], loyalty['price'], loyalty['percent']), ('percent', None, 40))
        self.assertEqual((loyalty['start'], loyalty['end']), ('2026-12-31', '2027-01-01'))
        self.assertIn('※기간 외 20% L.POINT 할인', loyalty['condition'])
        self.assertEqual((quantity['kind'], quantity['price'], quantity['percent']), ('percent', 15450, 50))
        self.assertIn('2개 이상 구매시 1개당', quantity['condition'])

    def test_cards_and_badges_belong_to_terms(self):
        lines = ['행사카드 40% 할인 롯데카드/NH농협카드/우리카드 뚱띠 방어회(250g) 43,300원 → 25,980원',
                 '신상품NEW 울샴푸 오리지널(3L+3L) 16,980원',
                 'L.POINT 50% 할인 통큰 딸기(500g/팩/국산) 비회원가15,980 → 7,990원 ※1인 2팩 한정']
        rows = list(lotte_rows({'descriptions': lines}))
        self.assertEqual([(r['name'], r['price']) for r in rows],
                         [('뚱띠 방어회(250g)', 25980), ('울샴푸 오리지널(3L+3L)', 16980),
                          ('통큰 딸기(500g/팩/국산)', 7990)])
        self.assertEqual(rows[0]['condition'], '행사카드 40% 할인 롯데카드/NH농협카드/우리카드')
        self.assertEqual(rows[1]['condition'], '신상품NEW')
        lines = ['(대란/30입/국산) 비회원가 7,990원 → L.POINT 회원가 5,990원 → 4,990원',
                 '한라봉/레드향(각 1.5kg) 비회원가 16,990/19,990원 → 13,990/16,990원']
        self.assertEqual(list(lotte_rows({'descriptions': lines})), [])

    def test_skips_ambiguous_prices_and_banner_text(self):
        lines = ['호빵(상품별 규격 상이) 5,190~9,490원',
                 '큰초밥/큰치킨(각 1팩) 11,990/9,990원',
                 '한라봉(개) 3개 구매시 7,980원 1개 구매시 각3,990원',
                 '꽝없는 100% 당첨', 'EVENT 최대 30% 할인 혜택',
                 '※선착순(1명) 1,000원', '상품 300원 → 500원',
                 '상품 3,000원 → 2,000원 다른 상품 4,000원 → 2,000원',
                 'L.POINT 2천원 할인 통큰딸기(500g) ※1인 2팩 구매 한정']
        self.assertEqual(list(lotte_rows({'descriptions': lines})), [])
