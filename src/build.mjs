// 조사 원자료를 가격표로 바꾸는 순수 함수 모음. 네트워크와 파일은 다루지 않습니다.

export const SOURCE = '한국소비자원 참가격';
export const MIN_STORES = 3;
export const MIN_GOODS = 100;

const norm = (s) => s.replace(/\s+/g, '');

export const CHAINS = [
  {
    id: 'emart',
    name: '이마트',
    match: (s) => s.startsWith('이마트') && !/^이마트(24|트레이더스|에브리데이)/.test(s),
  },
  { id: 'nonghyup', name: '농협 하나로', match: (s) => s.includes('농협') || s.includes('하나로') },
  { id: 'lottesuper', name: '롯데슈퍼', match: (s) => s.includes('롯데슈퍼') },
  { id: 'gsfresh', name: 'GS더프레시', match: (s) => s.includes('GS더프레시') },
];

export const chainOf = (storeName) => CHAINS.find((c) => c.match(norm(storeName ?? '')))?.id ?? null;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeEntities = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (all, e) => {
    if (e[0] !== '#') return ENTITIES[e.toLowerCase()];
    const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });

/** 자식이 모두 값만 가진 태그이고 goodId/entpId/code 중 하나가 있으면 한 행으로 봅니다. */
export function parseRows(xml) {
  const rows = [];
  const stack = [{ kids: [], text: '' }];
  const token = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<[?!][^>]*>|<(\/?)([^\s/>]+)[^>]*?(\/?)>|([^<]+)/g;
  for (const [, cdata, closing, tag, selfClosing, text] of xml.matchAll(token)) {
    const top = stack[stack.length - 1];
    if (cdata !== undefined) top.text += cdata;
    else if (text !== undefined) top.text += decodeEntities(text);
    else if (tag === undefined) continue;
    else if (selfClosing) top.kids.push({ tag, kids: [], text: '' });
    else if (!closing) stack.push({ tag, kids: [], text: '' });
    else if (stack.length > 1) {
      const el = stack.pop();
      stack[stack.length - 1].kids.push(el);
      if (el.kids.length && el.kids.every((k) => !k.kids.length)) {
        const row = Object.fromEntries(el.kids.map((k) => [k.tag, k.text.trim()]));
        if ('goodId' in row || 'entpId' in row || 'code' in row) rows.push(row);
      }
    }
  }
  return rows;
}

/** 끝의 괄호 묶음을 규격으로 떼어 냅니다. 괄호가 겹쳐도 짝을 맞춥니다. */
export function splitName(name) {
  const full = name.trim();
  if (full.endsWith(')')) {
    let depth = 0;
    for (let i = full.length - 1; i >= 0; i--) {
      if (full[i] === ')') depth++;
      else if (full[i] === '(' && --depth === 0) {
        const n = full.slice(0, i).trim();
        return n ? { n, s: full.slice(i + 1, -1).trim() } : { n: full, s: '' };
      }
    }
  }
  return { n: full, s: '' };
}

/** 한 조사일의 가격 행 → { 체인: { 상품ID: [가격, 플래그, 매장 수] } } */
export function aggregateSurvey(rows, ref) {
  // 같은 매장·상품이 두 번 오면 나중에 입력된 값만 씁니다.
  const latest = new Map();
  for (const row of rows) {
    if (!(Number(row.goodPrice) > 0)) continue;
    const id = `${row.goodId}|${row.entpId}`;
    const old = latest.get(id);
    const stamp = (r) => `${r.inputDttm ?? ''}|${String(r.goodPrice).padStart(12, '0')}`;
    if (!old || stamp(row) > stamp(old)) latest.set(id, row);
  }
  const groups = new Map();
  for (const row of latest.values()) {
    const chain = chainOf(ref.stores[row.entpId]);
    if (!chain) continue;
    const id = `${chain}|${row.goodId}`;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }
  const out = Object.fromEntries(CHAINS.map((c) => [c.id, {}]));
  for (const id of [...groups.keys()].sort()) {
    const list = groups.get(id);
    if (list.length < MIN_STORES) continue;
    const [chain, goodId] = id.split('|');
    const counts = new Map();
    for (const r of list) counts.set(Number(r.goodPrice), (counts.get(Number(r.goodPrice)) ?? 0) + 1);
    const [price] = [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
    const half = (field) => list.filter((r) => r[field] === 'Y').length * 2 >= list.length;
    out[chain][goodId] = [price, (half('goodDcYn') ? 1 : 0) | (half('plusoneYn') ? 2 : 0), list.length];
  }
  return out;
}

export const goodsIn = (survey, chain) => Object.keys(survey.chains[chain] ?? {}).length;
export const qualifies = (survey, chain) => goodsIn(survey, chain) >= MIN_GOODS;

function isFresh(categories, code) {
  const seen = new Set();
  let c = categories[code];
  while (c && !seen.has(c)) {
    seen.add(c);
    if (c.name === '신선식품') return true;
    c = categories[c.high];
  }
  return false;
}

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** 저장한 조사들 → docs/prices.json 객체. 체인마다 조건을 채운 최신 조사일과 그 직전 조사일을 씁니다. */
export function buildTable(ref, surveys) {
  const newest = [...surveys].sort((a, b) => compare(b.day, a.day));
  const picked = CHAINS.map((c) => {
    const [cur, prev] = newest.filter((s) => qualifies(s, c.id));
    return { ...c, cur, prev };
  }).filter((c) => c.cur);

  const goods = [];
  for (const [id, good] of Object.entries(ref.goods)) {
    const p = {};
    for (const c of picked) {
      const now = c.cur.chains[c.id][id];
      if (now) p[c.id] = [now[0], c.prev?.chains[c.id][id]?.[0] ?? 0, now[1]];
    }
    if (!Object.keys(p).length) continue;
    const { n, s } = splitName(good.name);
    const row = { n, s, c: ref.categories[good.cls]?.name ?? '', f: isFresh(ref.categories, good.cls) ? 1 : 0, p };
    goods.push({ id, row });
  }
  goods.sort(
    (a, b) =>
      compare(a.row.c, b.row.c) || compare(a.row.n, b.row.n) || compare(a.row.s, b.row.s) || compare(a.id, b.id),
  );

  return {
    v: 1,
    source: SOURCE,
    chains: picked.map((c) => ({ id: c.id, name: c.name, day: c.cur.day, prev: c.prev?.day ?? null })),
    goods: goods.map((g) => g.row),
  };
}
