// 참가격 API에서 조사 가격을 받아 data/ 에 집계를 쌓고 docs/prices.json 을 만듭니다.
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { aggregateSurvey, buildTable, CHAINS, goodsIn, parseRows, qualifies } from './build.mjs';

const BASE = 'https://apis.data.go.kr/B551919/ProductPriceInfoService';
export const LIMITS = {
  requests: 1700, // 재시도까지 포함한 한 번 실행의 상한 (하루 한도 2000)
  runMs: 18 * 60_000,
  gapMs: 200, // 초당 약 5건
  concurrency: 3,
  timeoutMs: 20_000,
  attempts: 5,
  networkFailures: 3, // 연결 실패로 끝난 요청이 이만큼 이어지면 실행을 멈춤
};
const PROBE_WEEKS = 6;
const PROBE_GOODS = 3;
const REFRESH_DAYS = 21;
const KEEP_SURVEYS = 6;
const MAX_FAIL_RATE = 0.02;
const MIN_KEEP_RATIO = 0.6;
const DAY_MS = 86_400_000;

/** 실행 전체를 멈춰야 하는 오류: quota(하루 한도), budget(요청·시간 상한), auth(인증키), network(연결 불가) */
class StopError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

export function normalizeKey(raw) {
  const key = (raw ?? '').trim();
  if (!/%[0-9a-f]{2}/i.test(key)) return key;
  try {
    return decodeURIComponent(key);
  } catch {
    return key;
  }
}

export function makeRedactor(raw) {
  const key = normalizeKey(raw);
  const forms = [raw?.trim(), key];
  if (key) forms.push(encodeURIComponent(key), encodeURI(key), new URLSearchParams({ k: key }).toString().slice(2));
  const escaped = [...new Set(forms.filter(Boolean))]
    .sort((a, b) => b.length - a.length)
    .map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = escaped.length ? new RegExp(escaped.join('|'), 'gi') : null;
  return (message) => {
    let text = String(message);
    if (pattern) text = text.replace(pattern, '[key]');
    return text.replace(/https?:\/\/\S+/gi, '[url]').replace(/serviceKey=[^&\s]*/gi, 'serviceKey=[key]');
  };
}

function createClient({ key, fetch, sleep, now, limits }) {
  const started = now();
  let next = started;
  const client = { used: 0, left: () => limits.requests - client.used };
  let unreachable = 0; // 연결 실패로 끝난 요청이 이어진 횟수
  let down = null; // 연결 중단 뒤에는 새 요청과 재시도를 받지 않습니다

  async function once(url) {
    if (down) throw down;
    if (client.used >= limits.requests) throw new StopError('budget', '요청 상한에 도달했습니다');
    if (now() - started >= limits.runMs) throw new StopError('budget', '실행 시간 상한에 도달했습니다');
    client.used++;
    const at = Math.max(next, now());
    next = at + limits.gapMs;
    if (at > now()) await sleep(at - now());
    if (down) throw down;
    const res = await fetch(url, { signal: AbortSignal.timeout(limits.timeoutMs) });
    const body = await res.text();
    unreachable = 0;
    return { status: res.status, body };
  }

  client.get = async (op, params = {}) => {
    const url = `${BASE}/${op}?${new URLSearchParams({ serviceKey: key, ...params })}`;
    let last;
    let disconnected = false; // 마지막 시도가 연결 단계에서 실패했는지
    for (let attempt = 0; attempt < limits.attempts; attempt++) {
      if (attempt) {
        if (down) throw down;
        await sleep(1000 * 2 ** (attempt - 1));
      }
      let status, body;
      try {
        ({ status, body } = await once(url));
        disconnected = false;
      } catch (error) {
        if (error instanceof StopError) throw error;
        disconnected = true;
        last = new Error(`${op}: 연결 실패 (${error.cause?.code ?? error.message})`);
        continue;
      }
      const reason = Number(body.match(/<returnReasonCode>\s*(\d+)/)?.[1] ?? NaN);
      if (reason === 22) throw new StopError('quota', '하루 호출 한도를 다 썼습니다');
      if ([20, 30, 31, 32, 33].includes(reason) || status === 401 || status === 403) {
        throw new StopError('auth', `${op}: 인증키를 확인해야 합니다 (HTTP ${status}, 코드 ${reason || '없음'})`);
      }
      last = new Error(`${op}: HTTP ${status}, 코드 ${reason || '없음'}`);
      if (status === 429 || status >= 500 || reason) continue;
      if (status !== 200) throw last;
      if (!/<(response|result)[\s/>]/.test(body)) {
        last = new Error(`${op}: 알 수 없는 응답`);
        continue;
      }
      const rows = parseRows(body);
      const code = body.match(/<resultCode>\s*([^<\s]*)/)?.[1];
      if (!rows.length && code && !['00', '0', 'INFO-000'].includes(code)) {
        throw new Error(`${op}: 결과 코드 ${code}`);
      }
      return rows;
    }
    if (disconnected && ++unreachable >= limits.networkFailures) {
      down = new StopError('network', `API 서버에 연결할 수 없어 수집을 멈춥니다 (${last.message})`);
      throw down;
    }
    throw last;
  };
  return client;
}

const sorted = (entries) => Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

async function fetchRef(client, saved) {
  const goods = await client.get('getProductInfoSvc.do');
  const stores = await client.get('getStoreInfoSvc.do');
  const codes = await client.get('getStandardInfoSvc.do', { classCode: 'AL' });
  const ref = {
    goods: sorted(
      goods.filter((r) => r.goodId && r.goodName).map((r) => [r.goodId, { name: r.goodName, cls: r.goodSmlclsCode ?? '' }]),
    ),
    stores: sorted(stores.filter((r) => r.entpId && r.entpName).map((r) => [r.entpId, r.entpName])),
    categories: sorted(codes.filter((r) => r.code).map((r) => [r.code, { name: r.codeName ?? '', high: r.highCode ?? '' }])),
  };
  for (const part of ['goods', 'stores', 'categories']) {
    const count = Object.keys(ref[part]).length;
    if (!count || count < Object.keys(saved?.[part] ?? {}).length * MIN_KEEP_RATIO) {
      throw new Error(`기준정보 ${part}가 너무 적습니다 (${count}건)`);
    }
  }
  return ref;
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** 상품별 가격을 동시에 몇 건씩 받습니다. 실패가 2%를 넘으면 null 을 돌려줍니다. */
async function fetchDay(client, day, goodIds, known, limits, warn) {
  const rows = [];
  const allowed = Math.floor(goodIds.length * MAX_FAIL_RATE);
  let index = 0;
  let failed = 0;
  let stop = null;
  async function worker() {
    while (!stop && failed <= allowed && index < goodIds.length) {
      const goodId = goodIds[index++];
      try {
        const got = known.get(goodId) ?? (await client.get('getProductPriceInfoSvc', { goodInspectDay: day.replaceAll('-', ''), goodId }));
        for (const row of got) rows.push({ ...row, goodId });
      } catch (error) {
        if (error instanceof StopError) stop = error;
        else if (++failed === 1) warn(`${day}: ${error.message}`);
      }
    }
  }
  await Promise.all(Array.from({ length: limits.concurrency }, worker));
  if (stop) throw stop;
  return failed > allowed ? null : rows;
}

/** 체인별로 상품이 줄지 않은 쪽을 남깁니다. 자료가 늦게 채워지거나 잠깐 빠져도 뒤로 가지 않습니다. */
function mergeSurvey(old, fresh) {
  if (!old) return fresh;
  const chains = Object.fromEntries(
    CHAINS.map(({ id }) => [id, (goodsIn(fresh, id) >= goodsIn(old, id) ? fresh : old).chains[id] ?? {}]),
  );
  return { day: fresh.day, chains };
}

export function recentFridays(nowMs, count = PROBE_WEEKS) {
  const kst = new Date(nowMs + 9 * 3_600_000);
  const today = Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate());
  const friday = today - ((kst.getUTCDay() + 2) % 7) * DAY_MS;
  return Array.from({ length: count }, (_, i) => new Date(friday - i * 7 * DAY_MS).toISOString().slice(0, 10));
}

async function updateSurveys({ client, ref, surveys, save, fail, now, limits, log, warn }) {
  const goodIds = Object.keys(ref.goods);
  const sample = Array.from({ length: PROBE_GOODS }, (_, i) => goodIds[Math.floor((i * goodIds.length) / PROBE_GOODS)]);
  const today = Date.parse(recentFridays(now(), 1)[0]);
  const days = [...new Set([...recentFridays(now()), ...surveys.keys()])].sort().reverse();

  for (const day of days) {
    const old = surveys.get(day);
    const age = Math.floor((now() + 9 * 3_600_000 - Date.parse(day)) / DAY_MS);
    const newer = [...surveys.values()].filter((s) => s.day > day);
    const needed = CHAINS.some((c) => newer.filter((s) => qualifies(s, c.id)).length < 2);
    if (old ? age >= REFRESH_DAYS : !needed || Date.parse(day) < today - (PROBE_WEEKS - 1) * 7 * DAY_MS) continue;

    const known = new Map();
    if (!old) {
      let errored = false;
      for (const goodId of new Set(sample)) {
        try {
          const rows = await client.get('getProductPriceInfoSvc', { goodInspectDay: day.replaceAll('-', ''), goodId });
          known.set(goodId, rows);
          if (rows.length) break;
        } catch (error) {
          if (error instanceof StopError) throw error;
          errored = true;
          warn(`${day}: ${error.message}`);
        }
      }
      if (![...known.values()].some((rows) => rows.length)) {
        if (errored) {
          fail();
          warn(`${day}: 조사 자료를 확인하지 못했습니다`);
        } else log(`${day}: 조사 자료 없음`);
        continue;
      }
    }
    // 끝까지 받지 못할 날은 저장할 수 없으므로 시작하지 않습니다.
    if (client.left() < goodIds.length - known.size) {
      log(`${day}: 남은 요청이 부족해 다음 실행으로 미룹니다`);
      break;
    }
    const rows = await fetchDay(client, day, goodIds, known, limits, warn);
    if (!rows) {
      fail();
      warn(`${day}: 실패가 많아 저장하지 않고 수집을 멈춥니다`);
      break;
    }
    const survey = mergeSurvey(old, { day, chains: aggregateSurvey(rows, ref) });
    surveys.set(day, survey);
    await save(survey);
    log(`${day}: ${CHAINS.map((c) => `${c.name} ${goodsIn(survey, c.id)}`).join(', ')}`);
  }
}

export async function collect({
  root,
  key: rawKey,
  fetch = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  log: write = console.log,
  limits: overrides = {},
}) {
  const redact = makeRedactor(rawKey);
  const log = (message) => write(redact(message));
  const warn = (message) => log(`[주의] ${message}`);
  const limits = { ...LIMITS, ...overrides };
  const key = normalizeKey(rawKey);
  let client;
  try {
    if (!key) throw new Error('DATA_GO_KR_KEY 환경변수가 없습니다');
    client = createClient({ key, fetch, sleep, now, limits });
    const refPath = join(root, 'data', 'ref.json');
    const surveyDir = join(root, 'data', 'surveys');
    const pricesPath = join(root, 'docs', 'prices.json');
    await mkdir(surveyDir, { recursive: true });
    await mkdir(join(root, 'docs'), { recursive: true });

    const surveys = new Map();
    for (const file of await readdir(surveyDir)) {
      if (!file.endsWith('.json')) continue;
      const survey = await readJson(join(surveyDir, file));
      surveys.set(survey.day, survey);
    }
    let ref = await readJson(refPath);
    let stop = null;
    let incomplete = false; // 확인하거나 받지 못한 조사일이 있으면 실패로 끝냅니다
    try {
      try {
        ref = await fetchRef(client, ref);
        await writeFile(refPath, JSON.stringify(ref));
      } catch (error) {
        if (!ref || (error instanceof StopError && error.kind !== 'budget')) throw error;
        warn(`저장해 둔 기준정보를 씁니다: ${error.message}`);
      }
      const save = (survey) => writeFile(join(surveyDir, `${survey.day}.json`), JSON.stringify(survey));
      const fail = () => {
        incomplete = true;
      };
      await updateSurveys({ client, ref, surveys, save, fail, now, limits, log, warn });
    } catch (error) {
      if (!(error instanceof StopError)) throw error;
      stop = error;
      warn(error.message);
    }

    for (const day of [...surveys.keys()].sort().reverse().slice(KEEP_SURVEYS)) {
      await rm(join(surveyDir, `${day}.json`), { force: true });
      surveys.delete(day);
    }

    const previous = await readJson(pricesPath);
    const table = ref ? buildTable(ref, [...surveys.values()]) : { goods: [] };
    if (!table.goods.length) {
      if (!previous) throw new Error('쓸 수 있는 조사 자료가 없고 이전 prices.json 도 없습니다');
      warn('쓸 수 있는 조사 자료가 없어 이전 prices.json 을 유지합니다');
    } else if (previous && table.goods.length < previous.goods.length * MIN_KEEP_RATIO) {
      throw new Error(`상품 수가 ${previous.goods.length}개에서 ${table.goods.length}개로 줄어 쓰지 않습니다`);
    } else {
      await writeFile(pricesPath, JSON.stringify(table));
      log(`prices.json: 상품 ${table.goods.length}개`);
    }
    log(`요청 ${client.used}회`);
    // 인증키 오류나 연결 불가는 조용히 지나가면 가격표가 계속 낡으므로 실패로 알립니다.
    const failed = incomplete || stop?.kind === 'auth' || stop?.kind === 'network';
    return { exitCode: failed ? 1 : 0, requests: client.used };
  } catch (error) {
    log(`[실패] ${error.message}`);
    return { exitCode: 1, requests: client?.used ?? 0 };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const { exitCode } = await collect({ root, key: process.env.DATA_GO_KR_KEY });
  process.exitCode = exitCode;
}
