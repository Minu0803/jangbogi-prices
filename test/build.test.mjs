import assert from 'node:assert/strict';
import test from 'node:test';
import { aggregateSurvey, buildTable, chainOf, parseRows, splitName } from '../src/build.mjs';

test('parseRows: 묶음 태그 이름에 상관없이 읽고 문자 참조를 풉니다', () => {
  const xml = `<?xml version="1.0"?><response><result>
    <iros.openapi.service.vo.goodPriceVO><goodId>35</goodId><goodPrice>1800</goodPrice><plusoneYn/></iros.openapi.service.vo.goodPriceVO>
    <item><entpId>1</entpId><entpName>A &amp; B &#40;점&#x29;</entpName></item>
    <other><code><![CDATA[x<y]]></code></other>
    <meta><count>2</count></meta>
  </result></response>`;
  assert.deepEqual(parseRows(xml), [
    { goodId: '35', goodPrice: '1800', plusoneYn: '' },
    { entpId: '1', entpName: 'A & B (점)' },
    { code: 'x<y' },
  ]);
  assert.deepEqual(parseRows('<response><result/></response>'), []);
});

test('splitName: 마지막 괄호 묶음만 규격으로 뗍니다', () => {
  assert.deepEqual(splitName('코카콜라(1.8L)'), { n: '코카콜라', s: '1.8L' });
  assert.deepEqual(splitName('쇠고기 등심(1등급, 100g)'), { n: '쇠고기 등심', s: '1등급, 100g' });
  assert.deepEqual(splitName('햇반 (흰밥) (210g(3개))'), { n: '햇반 (흰밥)', s: '210g(3개)' });
  assert.deepEqual(splitName('애호박'), { n: '애호박', s: '' });
  assert.deepEqual(splitName('호정가 조청유과 200g'), { n: '호정가 조청유과 200g', s: '' });
});

test('chainOf', () => {
  const cases = {
    이마트성수점: 'emart',
    '이마트24(본사)': null,
    '이마트 트레이더스 하남점': null,
    이마트에브리데이: null,
    '(주)농협유통 창동점': 'nonghyup',
    '하나로마트 양재점': 'nonghyup',
    롯데슈퍼G방배점: 'lottesuper',
    롯데마트: null,
    GS더프레시잠실점: 'gsfresh',
    'GS25(본사)': null,
  };
  for (const [name, chain] of Object.entries(cases)) assert.equal(chainOf(name), chain, name);
});

const stores = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [String(i), `이마트${i}점`]));
const row = (goodId, entpId, goodPrice, extra = {}) => ({ goodId, entpId: String(entpId), goodPrice: String(goodPrice), ...extra });

test('aggregateSurvey: 최빈값, 동률은 낮은 값, 0 이하와 매장 3곳 미만 제외', () => {
  const rows = [
    ...[3000, 3000, 2000, 2000, 2500, 0].map((p, i) => row('1', i, p)),
    ...[500, 500].map((p, i) => row('2', i, p)),
    row('2', 2, -1),
    ...[900, 800, 800].map((p, i) => row('3', i, p)),
    row('3', 0, 900, { inputDttm: '2' }), // 같은 매장의 중복 입력은 한 곳
  ];
  assert.deepEqual(aggregateSurvey(rows, { stores }).emart, { 1: [2000, 0, 5], 3: [800, 0, 3] });
});

test('aggregateSurvey: 절반 이상이 Y 일 때만 행사 표시', () => {
  const flags = (dc, plus) => {
    const rows = [0, 1, 2, 3].map((i) => row('1', i, 100, { ...(i < dc && { goodDcYn: 'Y' }), plusoneYn: i < plus ? 'Y' : 'N' }));
    return aggregateSurvey(rows, { stores }).emart['1'][1];
  };
  assert.equal(flags(1, 1), 0);
  assert.equal(flags(2, 0), 1);
  assert.equal(flags(0, 2), 2);
  assert.equal(flags(4, 3), 3);
});

const goodIds = Array.from({ length: 101 }, (_, i) => String(i + 1));
const ref = {
  goods: Object.fromEntries(goodIds.map((id) => [id, { name: `상품${id}(1개)`, cls: id === '1' ? 'meat' : 'cola' }])),
  categories: {
    fresh: { name: '신선식품', high: '' },
    meat: { name: '돼지고기', high: 'fresh' },
    cola: { name: '콜라', high: 'processed' },
    processed: { name: '가공식품', high: '' },
  },
  stores,
};
const survey = (day, chains) => ({
  day,
  chains: Object.fromEntries(
    Object.entries(chains).map(([id, [count, price]]) => [
      id,
      Object.fromEntries(goodIds.slice(0, count).map((g) => [g, [price, 0, 3]])),
    ]),
  ),
});

test('buildTable: 체인마다 따로 최신·직전 조사일을 고릅니다', () => {
  const table = buildTable(ref, [
    survey('2026-11-20', { emart: [100, 10], gsfresh: [100, 70] }),
    survey('2026-12-18', { emart: [101, 30], gsfresh: [1, 90], lottesuper: [99, 5] }),
    survey('2026-12-04', { emart: [100, 20], gsfresh: [100, 80] }),
    survey('2026-11-06', { nonghyup: [100, 40] }),
  ]);
  assert.deepEqual(table.chains, [
    { id: 'emart', name: '이마트', day: '2026-12-18', prev: '2026-12-04' },
    { id: 'nonghyup', name: '농협 하나로', day: '2026-11-06', prev: null },
    { id: 'gsfresh', name: 'GS더프레시', day: '2026-12-04', prev: '2026-11-20' },
  ]);
  assert.equal(table.v, 1);
  assert.equal(table.goods.length, 101);
  const find = (n) => table.goods.find((g) => g.n === n);
  assert.deepEqual(find('상품1'), {
    n: '상품1',
    s: '1개',
    c: '돼지고기',
    f: 1,
    p: { emart: [30, 20, 0], nonghyup: [40, 0, 0], gsfresh: [80, 70, 0] },
  });
  assert.deepEqual(find('상품101').p, { emart: [30, 0, 0] });
  assert.equal(find('상품101').f, 0);
});

test('buildTable: 체인이 하나도 없는 상품은 빠지고 입력 순서에 영향받지 않습니다', () => {
  const surveys = [survey('2026-12-04', { emart: [100, 20] }), survey('2026-12-18', { emart: [100, 30] })];
  const a = buildTable(ref, surveys);
  const reversed = { ...ref, goods: Object.fromEntries(Object.entries(ref.goods).reverse()) };
  assert.equal(JSON.stringify(a), JSON.stringify(buildTable(reversed, [...surveys].reverse())));
  assert.equal(a.goods.length, 100);
});
