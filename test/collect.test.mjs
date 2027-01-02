import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { collect, makeRedactor, normalizeKey, recentFridays } from '../src/collect.mjs';

const KEY = 'ab+cd/ef==';
const NOW = Date.parse('2026-12-29T00:00:00Z');
const GOODS = 150;
const STORES = ['이마트', '농협하나로', '롯데슈퍼', 'GS더프레시'].flatMap((name, c) =>
  [0, 1, 2].map((i) => ({ id: String(c * 10 + i), name: `${name}${i}점`, chain: c })),
);
const tag = (o) => `<row>${Object.entries(o).map(([k, v]) => `<${k}>${v}</${k}>`).join('')}</row>`;
const xml = (rows) => `<response><result>${rows.map(tag).join('')}</result></response>`;
const errorXml = (code) =>
  `<OpenAPI_ServiceResponse><cmmMsgHeader><returnReasonCode>${code}</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>`;
const allChains = () => true;
const DAYS = { '2026-12-18': allChains, '2026-12-04': allChains, '2026-11-20': allChains };

/** days: 조사일 → (체인 번호, 상품 번호) => 자료가 있는지. hook 이 값을 주면 그 응답을 씁니다. */
function fakeApi({ days = DAYS, hook } = {}) {
  const calls = [];
  const fetch = async (url) => {
    const u = new URL(url);
    const op = u.pathname.split('/').pop();
    const day = u.searchParams.get('goodInspectDay')?.replace(/(\d{4})(\d\d)(\d\d)/, '$1-$2-$3');
    const goodId = u.searchParams.get('goodId');
    const call = { op, day, goodId, url };
    calls.push(call);
    const custom = hook?.(call, calls.length);
    if (custom) return new Response(custom.body ?? '', { status: custom.status ?? 200 });
    let rows;
    if (op === 'getProductInfoSvc.do') {
      rows = Array.from({ length: GOODS }, (_, i) => ({ goodId: i + 1, goodName: `상품${i + 1}(1L)`, goodSmlclsCode: 'S' }));
    } else if (op === 'getStoreInfoSvc.do') rows = STORES.map((s) => ({ entpId: s.id, entpName: s.name }));
    else if (op === 'getStandardInfoSvc.do') rows = [{ code: 'S', codeName: '콜라', highCode: '' }];
    else {
      assert.equal(op, 'getProductPriceInfoSvc');
      rows = STORES.filter((s) => days[day]?.(s.chain, Number(goodId))).map((s) => ({
        goodInspectDay: day.replaceAll('-', ''),
        entpId: s.id,
        goodId,
        goodPrice: 1000 + Number(goodId),
      }));
    }
    return new Response(xml(rows));
  };
  return { fetch, calls };
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'prices-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const logs = [];
  const slept = [];
  let clock = NOW;
  const run = (api, options = {}) =>
    collect({
      root,
      key: KEY,
      fetch: api.fetch,
      now: () => clock,
      sleep: async (ms) => {
        slept.push(ms);
        clock += ms;
      },
      log: (line) => logs.push(line),
      ...options,
    });
  const prices = async () => JSON.parse(await readFile(join(root, 'docs', 'prices.json'), 'utf8'));
  const raw = () => readFile(join(root, 'docs', 'prices.json'), 'utf8');
  const stored = () => readdir(join(root, 'data', 'surveys'));
  return { root, run, logs, slept, prices, raw, stored, elapsed: () => clock - NOW };
}

test('recentFridays 는 한국 날짜를 씁니다', () => {
  assert.equal(recentFridays(Date.parse('2026-12-17T15:00:00Z'), 1)[0], '2026-12-18');
  assert.equal(recentFridays(Date.parse('2026-12-17T14:59:00Z'), 1)[0], '2026-12-11');
});

test('첫 실행은 조사일 두 개를 받고, 다시 돌려도 결과가 바이트까지 같습니다', async (t) => {
  const s = await setup(t);
  const api = fakeApi();
  const first = await s.run(api);
  assert.equal(first.exitCode, 0);
  assert.deepEqual(await s.stored(), ['2026-12-04.json', '2026-12-18.json']);
  assert.ok(first.requests >= 3 + GOODS * 2 && first.requests < 3 + GOODS * 2 + 12, String(first.requests));
  assert.ok(api.calls.every((c) => c.url.includes(`serviceKey=${encodeURIComponent(KEY)}&`) || c.url.endsWith(encodeURIComponent(KEY))));
  assert.ok(s.elapsed() >= (first.requests - 1) * 200, '초당 5건을 넘지 않습니다');
  const table = await s.prices();
  assert.equal(table.goods.length, GOODS);
  assert.equal(table.chains.length, 4);
  assert.deepEqual(table.goods[0].p.emart.length, 3);

  const bytes = await s.raw();
  const second = await s.run(fakeApi());
  assert.equal(await s.raw(), bytes);
  // 11일 지난 12-18만 다시 받습니다. 25일 지난 12-04는 받지 않습니다.
  assert.ok(second.requests >= 3 + GOODS && second.requests < 3 + GOODS + 8, String(second.requests));
});

test('일부 체인만 올라온 최신 조사일은 체인별로 직전 조사일을 씁니다', async (t) => {
  const s = await setup(t);
  const partial = { ...DAYS, '2026-12-18': (chain, good) => chain === 0 || good === 1 };
  assert.equal((await s.run(fakeApi({ days: partial }))).exitCode, 0);
  assert.deepEqual(await s.stored(), ['2026-11-20.json', '2026-12-04.json', '2026-12-18.json']);
  const days = Object.fromEntries((await s.prices()).chains.map((c) => [c.id, [c.day, c.prev]]));
  assert.deepEqual(days.emart, ['2026-12-18', '2026-12-04']);
  assert.deepEqual(days.gsfresh, ['2026-12-04', '2026-11-20']);

  // 나중에 채워지면 반영하고, 다시 줄어든 응답으로는 덮어쓰지 않습니다.
  await s.run(fakeApi());
  assert.equal((await s.prices()).chains.find((c) => c.id === 'gsfresh').day, '2026-12-18');
  const full = await s.raw();
  await s.run(fakeApi({ days: partial }));
  assert.equal(await s.raw(), full);
});

test('요청 상한이 모자란 조사일은 시작하지 않고 저장하지 않습니다', async (t) => {
  const s = await setup(t);
  const result = await s.run(fakeApi(), { limits: { requests: GOODS + 50 } });
  assert.equal(result.exitCode, 0);
  assert.ok(result.requests <= GOODS + 50);
  assert.deepEqual(await s.stored(), ['2026-12-18.json']);
});

test('코드 22 는 재시도 없이 멈추고 받은 만큼만 씁니다', async (t) => {
  const s = await setup(t);
  const api = fakeApi({ hook: (c) => c.day === '2026-12-04' && c.goodId === '60' && { status: 429, body: errorXml(22) } });
  const result = await s.run(api);
  assert.equal(result.exitCode, 0);
  assert.equal(api.calls.filter((c) => c.day === '2026-12-04' && c.goodId === '60').length, 1);
  assert.ok(api.calls.filter((c) => c.day === '2026-12-04').length < 70);
  assert.equal(api.calls.filter((c) => c.day === '2026-11-20').length, 0);
  assert.deepEqual(await s.stored(), ['2026-12-18.json']);
  assert.equal((await s.prices()).chains[0].prev, null);
});

test('코드 23 과 연결 오류는 간격을 늘려 다시 시도합니다', async (t) => {
  const s = await setup(t);
  let failures = 0;
  const api = fakeApi({
    hook: (c) => {
      if (c.day !== '2026-12-18' || c.goodId !== '7' || failures >= 3) return null;
      if (++failures === 3) throw new TypeError('fetch failed');
      return { status: 429, body: errorXml(23) };
    },
  });
  assert.equal((await s.run(api)).exitCode, 0);
  assert.equal(api.calls.filter((c) => c.day === '2026-12-18' && c.goodId === '7').length, 4);
  for (const ms of [1000, 2000, 4000]) assert.ok(s.slept.includes(ms), String(ms));
  assert.equal((await s.prices()).goods.length, GOODS);
});

test('상품 요청이 2% 넘게 실패한 조사일은 저장하지 않습니다', async (t) => {
  const s = await setup(t);
  const broken = (limit) => fakeApi({ hook: (c) => c.day === '2026-12-18' && Number(c.goodId) <= limit && { status: 404 } });
  assert.equal((await s.run(broken(4))).exitCode, 1); // 저장한 자료도 이전 파일도 없음
  assert.deepEqual(await s.stored(), []);
  assert.equal((await s.run(broken(3))).exitCode, 0);
  assert.ok((await s.stored()).includes('2026-12-18.json'));
});

test('기준정보 갱신에 실패하면 저장해 둔 것을 씁니다', async (t) => {
  const s = await setup(t);
  await s.run(fakeApi());
  const bytes = await s.raw();
  const api = fakeApi({ hook: (c) => c.op === 'getStoreInfoSvc.do' && { status: 200, body: '<html>점검</html>' } });
  assert.equal((await s.run(api)).exitCode, 0);
  assert.equal(await s.raw(), bytes);
});

test('API 가 전부 실패해도 이전 파일을 남기고, 처음이면 실패로 끝납니다', async (t) => {
  const s = await setup(t);
  const down = () => fakeApi({ hook: () => ({ status: 500 }) });
  assert.equal((await s.run(down())).exitCode, 1);
  await s.run(fakeApi());
  const bytes = await s.raw();
  const files = await s.stored();
  assert.equal((await s.run(down())).exitCode, 1);
  assert.equal(await s.raw(), bytes);
  assert.deepEqual(await s.stored(), files);
});

const offline = () => {
  throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
};

test('연결 실패가 세 번 이어지면 바로 멈추고 실패로 알립니다', async (t) => {
  const s = await setup(t);
  await s.run(fakeApi());
  const bytes = await s.raw();
  const files = await s.stored();
  const api = fakeApi({ hook: offline });
  assert.equal((await s.run(api)).exitCode, 1);
  assert.equal(api.calls.length, 15); // 기준정보 1건 + 확인 2건, 각 5회
  assert.equal(await s.raw(), bytes);
  assert.deepEqual(await s.stored(), files);
  assert.match(s.logs.join('\n'), /연결할 수 없어 수집을 멈춥니다/);
});

test('수집 중에 연결이 끊기면 남은 작업도 곧 끝내고 받은 조사일은 남깁니다', async (t) => {
  const s = await setup(t);
  const api = fakeApi({ hook: (c) => c.day === '2026-12-04' && Number(c.goodId) > 10 && offline() });
  assert.equal((await s.run(api)).exitCode, 1);
  const lost = api.calls.filter((c) => c.day === '2026-12-04' && Number(c.goodId) > 10);
  assert.ok(lost.length <= 15, String(lost.length));
  assert.equal(api.calls.filter((c) => c.day === '2026-11-20').length, 0);
  assert.deepEqual(await s.stored(), ['2026-12-18.json']);
  assert.equal((await s.prices()).chains[0].day, '2026-12-18');
});

test('HTTP 응답을 받으면 연결 실패 횟수를 처음부터 셉니다', async (t) => {
  const s = await setup(t);
  const api = fakeApi({
    hook: (c) => {
      if (c.day !== '2026-12-18') return null;
      if (c.goodId === '11') return { status: 404 };
      return ['10', '12', '13'].includes(c.goodId) && offline();
    },
  });
  assert.equal((await s.run(api, { limits: { concurrency: 1 } })).exitCode, 1);
  assert.doesNotMatch(s.logs.join('\n'), /연결할 수 없어/);
  assert.match(s.logs.join('\n'), /2026-12-18: 실패가 많아/);
});

test('기준정보에서 연결 중단이 나면 저장해 둔 것으로 넘어가지 않고 멈춥니다', async (t) => {
  const s = await setup(t);
  await s.run(fakeApi());
  const bytes = await s.raw();
  const api = fakeApi({ hook: offline });
  assert.equal((await s.run(api, { limits: { networkFailures: 1 } })).exitCode, 1);
  assert.equal(api.calls.length, 5);
  assert.equal(await s.raw(), bytes);
});

test('기준정보 연결 실패 한 번은 저장해 둔 것을 쓰고 성공합니다', async (t) => {
  const s = await setup(t);
  await s.run(fakeApi());
  const api = fakeApi({ hook: (c) => c.op === 'getProductInfoSvc.do' && offline() });
  assert.equal((await s.run(api)).exitCode, 0);
  assert.match(s.logs.join('\n'), /저장해 둔 기준정보를 씁니다/);
});

test('확인에 실패한 날은 자료 없음으로 적지 않고 다음 날을 받은 뒤 실패로 알립니다', async (t) => {
  const s = await setup(t);
  const api = fakeApi({ hook: (c) => c.day === '2026-12-25' && { status: 404 } });
  assert.equal((await s.run(api)).exitCode, 1);
  const out = s.logs.join('\n');
  assert.match(out, /2026-12-25: 조사 자료를 확인하지 못했습니다/);
  assert.doesNotMatch(out, /2026-12-25: 조사 자료 없음/);
  assert.deepEqual(await s.stored(), ['2026-12-04.json', '2026-12-18.json']);
  assert.equal((await s.prices()).goods.length, GOODS);
});

test('모든 확인 응답이 비어 있으면 자료 없음으로 적고 성공합니다', async (t) => {
  const s = await setup(t);
  assert.equal((await s.run(fakeApi())).exitCode, 0);
  assert.match(s.logs.join('\n'), /2026-12-25: 조사 자료 없음/);
});

test('확인에 실패한 뒤 하루 한도로 멈춰도 실패로 알립니다', async (t) => {
  const s = await setup(t);
  const api = fakeApi({
    hook: (c) => {
      if (c.day === '2026-12-25') return { status: 404 };
      return c.day === '2026-12-18' && { status: 429, body: errorXml(22) };
    },
  });
  await mkdir(join(s.root, 'docs'), { recursive: true });
  await writeFile(join(s.root, 'docs', 'prices.json'), JSON.stringify({ v: 1, goods: [] }));
  assert.equal((await s.run(api)).exitCode, 1);
});

test('실패가 많은 날 앞에서 받은 조사일은 저장하고 실패로 알립니다', async (t) => {
  const s = await setup(t);
  const api = fakeApi({ hook: (c) => c.day === '2026-12-04' && Number(c.goodId) > 1 && Number(c.goodId) <= 5 && { status: 404 } });
  assert.equal((await s.run(api)).exitCode, 1);
  assert.deepEqual(await s.stored(), ['2026-12-18.json']);
  assert.equal((await s.prices()).goods.length, GOODS);
});

test('상품 수가 60% 밑으로 줄면 쓰지 않고 실패합니다', async (t) => {
  const s = await setup(t);
  await mkdir(join(s.root, 'docs'), { recursive: true });
  const old = JSON.stringify({ v: 1, goods: Array(GOODS * 2).fill({}) });
  await writeFile(join(s.root, 'docs', 'prices.json'), old);
  assert.equal((await s.run(fakeApi())).exitCode, 1);
  assert.equal(await s.raw(), old);
});

test('조사일 파일은 최신 6개만 남깁니다', async (t) => {
  const s = await setup(t);
  const dir = join(s.root, 'data', 'surveys');
  await mkdir(dir, { recursive: true });
  for (let month = 1; month <= 7; month++) {
    const day = `2026-0${month}-03`;
    await writeFile(join(dir, `${day}.json`), JSON.stringify({ day, chains: {} }));
  }
  await s.run(fakeApi());
  const files = await s.stored();
  assert.equal(files.length, 6);
  assert.equal(files[0], '2026-04-03.json');
});

test('인증키는 어떤 형태로도 로그에 남지 않습니다', async (t) => {
  const encoded = encodeURIComponent(KEY);
  assert.equal(normalizeKey(` ${encoded}\n`), KEY);
  assert.equal(normalizeKey(KEY), KEY);
  for (const given of [KEY, encoded]) {
    const redact = makeRedactor(given);
    const out = redact(`${KEY} ${encoded} ${encoded.toLowerCase()} https://x.test/?serviceKey=${encoded}`);
    assert.doesNotMatch(out, /ab(\+|%2b)cd|https:/i);

    const s = await setup(t);
    const api = fakeApi({
      hook: (c) => {
        throw new TypeError(`request to ${c.url} failed: ${KEY} ${encoded}`);
      },
    });
    assert.equal((await s.run(api, { key: given })).exitCode, 1);
    assert.ok(s.logs.length);
    assert.doesNotMatch(s.logs.join('\n'), /ab(\+|%2b)cd|https:/i);
    assert.ok(api.calls[0].url.endsWith(`serviceKey=${encoded}`));
  }
});

test('인증키 오류는 바로 멈추고 실패로 알립니다', async (t) => {
  const s = await setup(t);
  await s.run(fakeApi());
  const api = fakeApi({ hook: () => ({ status: 200, body: errorXml(30) }) });
  assert.equal((await s.run(api)).exitCode, 1);
  assert.equal(api.calls.length, 1);
});
