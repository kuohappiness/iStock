// 第 8 段在雲端驗得到的部分：check-secrets 的掃描（8-2）、recording-summary、資源的摘要（8-8）、1 分 K 的逐根比對（8-5）、
// 握手的介面比對。預期值都是手寫的字面值。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diffOpenApi, otherPaths, responseFields } from '@istock/adapter-sinopac';
import type { Bar } from '@istock/sdk';
import { CHUNK, createCheckBudget, createMatcher, scanPaths, tokensIn, TOKEN_MAX } from '../src/admin/secret-scan.ts';
import type { Matcher } from '../src/admin/secret-scan.ts';
import { scanUserSide } from '../src/admin/user-scan.ts';
import { currentPlatform } from '../src/platform/index.ts';
import { createRecordingSummarizer, summarizeRecording } from '../src/recording/summary.ts';
import { summarizeResources } from '../src/sources/resources.ts';
import type { ResourceRow } from '../src/sources/resources.ts';
import { compareBars, createHistoryKeeper, newBarTotals } from '../src/sources/sinopac.ts';

// 每次隨機產生的假金鑰（32 個 base58 的字）。
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'; // leak-ok: base58 的字母表，不是金鑰
const KEY = [...randomBytes(32)].map((b) => B58[b % 58]).join(''); // leak-ok: 每次隨機產生的假金鑰
const KEY2 = [...randomBytes(32)].map((b) => B58[b % 58]).join(''); // leak-ok: 每次隨機產生的假金鑰（當 secret key）
const fake = (n: number) => [...randomBytes(n)].map((b) => B58[b % 58]).join('');
const OTHER = fake(40); // leak-ok: 每次隨機產生的假值（保管處其他的值）
const SHORT = fake(12); // leak-ok: 同上，比較短的
const LONG = fake(600); // leak-ok: 同上，比 512 個字長的
/** 比對器：KEY 是 API 金鑰，KEY2 是另一把；其他的值：OTHER（前面接一段不像金鑰的字）、SHORT、LONG、每段都太短的一個。 */
/** 一段文字照讀檔的方式（一個字一個位元組）比，回幾處。 */
const countIn = (text: string, match: Matcher) => match.count(Buffer.from(text, 'latin1'));
const matcher = () => createMatcher({ prefixed: [KEY], anywhere: [KEY2], whole: [`head.${OTHER}`, SHORT, LONG, 'abc:def:ghi', ''] });

function tempDirFor(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'istock-s8-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('8-2 比對的範圍：API 金鑰的開頭 10 個字、兩把金鑰任何位置連續 24 個字（base64 是 32 個字）、保管處其他的值整段對上才算', () => {
  const match = matcher();
  assert.equal(countIn(`client PYAPI/${KEY.slice(0, 10)}/x`, match), 1, 'shioaji 標準錯誤那種：前 10 個字');
  assert.equal(countIn(KEY.slice(0, 9), match), 0);
  assert.equal(countIn(`...${KEY.slice(7, 17)}...`, match), 0, '開頭以外的 10 個字不算');
  assert.equal(countIn(`...${KEY.slice(5, 28)}...`, match), 0, '23 個字不算');
  assert.equal(countIn(`...${KEY.slice(5, 29)}...`, match), 1, '24 個字算');
  assert.equal(countIn(`...${KEY2.slice(0, 10)}...`, match), 0, '另一把的開頭 10 個字不算');
  assert.equal(countIn(`...${KEY2.slice(3, 27)}...`, match), 1);
  assert.equal(countIn(`Authorization: Basic ${Buffer.from(`user:${KEY2}`).toString('base64')}`, match), 1, '和別的字一起編成 base64');
  assert.equal(countIn(Buffer.from(KEY2.slice(0, 18)).toString('base64'), match), 0, 'base64 的 24 個字（原樣 18 個字）不算');
  assert.equal(countIn(Buffer.from(KEY2.slice(0, 24)).toString('base64'), match), 1, 'base64 的 32 個字（原樣 24 個字）算');
  assert.equal(countIn(`x=${encodeURIComponent(`${KEY2}/`)}`, match), 1);
  assert.equal(countIn('AbCdEfGhIjKlMnOpQrStUvWxYz0123456789', match), 0);
  assert.equal(countIn(`${KEY} and again ${KEY}`, match), 2, '兩段各算一處');
  // 保管處其他的值：像金鑰的一段整段對上才算（比 256 個字長的，從頭每 256 個字一段、最後一段對齊結尾）；只比原樣。
  assert.equal(countIn(`v=head.${OTHER}`, match), 1);
  assert.equal(countIn(`x${OTHER}y`, match), 1, '前後接著別的字也算');
  assert.equal(countIn(OTHER.slice(0, 39), match), 0, '少一個字不算');
  assert.equal(countIn(OTHER.slice(1), match), 0);
  assert.equal(countIn(OTHER.slice(0, 24), match), 0);
  assert.equal(countIn(Buffer.from(OTHER).toString('base64'), match), 0, '其他的值不比 base64');
  assert.equal(countIn(`s=${SHORT}`, match), 1, '比 24 個字短的也整段比');
  assert.equal(countIn(SHORT.slice(0, 11), match), 0);
  assert.equal(countIn(LONG, match), 1);
  assert.equal(countIn(LONG.slice(0, 256), match), 1);
  assert.equal(countIn(LONG.slice(256, 512), match), 1, '中間那段');
  assert.equal(countIn(LONG.slice(344), match), 1, '最後一段對齊結尾');
  assert.equal(countIn(LONG.slice(1, 257), match), 0, '錯開一個字不算');
  assert.equal(match.unchecked, 1, '每段都不到 10 個字的值沒辦法比，報出個數');
});

test('8-2 字段：使用者那邊只送像金鑰的字段，服務比對；太長的切成重疊的幾段，跨段的片段也對得上；UTF-16 去掉 NUL 也送', () => {
  const match = matcher();
  const tokens = tokensIn(`log line ${KEY.slice(3, 27)} end`);
  assert.ok(tokens.some(match));
  assert.ok(!tokensIn('short words only here').some(match));
  // 最長的比對片段是 256 個字：從切點前 255 個字開始、跨過切點一個字的，要完整出現在下一段裡。
  const long = 'a'.repeat(TOKEN_MAX - 255) + LONG.slice(0, 256) + 'b'.repeat(TOKEN_MAX);
  const parts = tokensIn(long);
  assert.ok(parts.every((t) => t.length <= TOKEN_MAX));
  assert.ok(parts.some(match), '跨過切點的片段在重疊的那段裡');
  const utf16 = Buffer.from(`set ${KEY} x`, 'utf16le').toString('latin1');
  assert.ok(tokensIn(utf16).some(match));
  assert.equal(countIn(utf16, match), 1);
});

test('8-2 比對的次數：一開始有幾次，用完要等；用掉的每段時間回一次，最多回到原本的次數', () => {
  let now = 1_000_000;
  const budget = createCheckBudget({ capacity: 3, refillMs: 1000, nowMs: () => now });
  assert.deepEqual([budget.take(), budget.take(), budget.take()], [{ ok: true, left: 2 }, { ok: true, left: 1 }, { ok: true, left: 0 }]);
  assert.deepEqual(budget.take(), { ok: false, waitMs: 1000 });
  now += 999;
  assert.deepEqual(budget.take(), { ok: false, waitMs: 1 });
  now += 1;
  assert.deepEqual(budget.take(), { ok: true, left: 0 });
  assert.deepEqual(budget.take(), { ok: false, waitMs: 1000 });
  now += 60_500;
  assert.deepEqual([budget.take(), budget.take(), budget.take(), budget.take()], [{ ok: true, left: 2 }, { ok: true, left: 1 }, { ok: true, left: 0 }, { ok: false, waitMs: 1000 }], '閒很久也只回到 3 次');
  now -= 5000;
  assert.equal(budget.take().ok, false, '時鐘往回走不多給');
  now += 125_000;
  assert.deepEqual(budget.take(3), { ok: true, left: 2 }, '要還有 3 次以上才開始，用掉 1 次');
  assert.deepEqual(budget.take(3), { ok: false, waitMs: 1000 });
  assert.deepEqual(budget.take(), { ok: true, left: 1 });
  assert.deepEqual(budget.take(3), { ok: false, waitMs: 2000 }, '等到回到 3 次');
});

test('8-2 掃檔：大檔分段也找得到跨段的；不存在的位置算沒讀到（optional 的不算）；略過的不算', async (t) => {
  const dir = tempDirFor(t);
  // 每次讀 CHUNK 個位元組：第一個分段的位置在 CHUNK。
  const first = CHUNK;
  const big = Buffer.alloc(3 * CHUNK, 0x20);
  big.write(KEY.slice(0, 12), first - 5, 'latin1');
  writeFileSync(join(dir, 'big.bin'), big);
  mkdirSync(join(dir, 'skip'));
  writeFileSync(join(dir, 'skip', 'a.log'), KEY);
  writeFileSync(join(dir, 'clean.log'), 'nothing here at all');
  // UTF-16 的檔：256 個字的一段是 512 個位元組，跨過讀檔的分段也找得到（放在最壞的位置：最後一個字從分段開始、開頭在分段前 510 個位元組）。
  const wide = Buffer.alloc(3 * CHUNK, 0x20);
  wide.write(LONG.slice(0, 256), first - 510, 'utf16le');
  writeFileSync(join(dir, 'wide.bin'), wide);
  const match = matcher();
  const result = await scanPaths([dir, join(dir, 'gone')], (chunk) => match.count(chunk), { skip: (p) => p.endsWith('skip') });
  result.hits.sort((x, y) => x.path.localeCompare(y.path));
  assert.deepEqual(result, { found: 2, files: 3, unread: 1, hits: [{ root: 0, path: 'big.bin', count: 1 }, { root: 0, path: 'wide.bin', count: 1 }], unreadPaths: [{ root: 1, path: '.' }] }, '不存在的位置算沒讀到；找到的與讀不到的報出在哪裡（不含內容）');
  const optional = await scanPaths([join(dir, 'gone')], () => 0, { optional: () => true });
  assert.deepEqual(optional, { found: 0, files: 0, unread: 0, hits: [], unreadPaths: [] });
});

test('8-2 使用者那邊：repo 的工作樹、指令歷史、程序的命令列；node_modules、.git、錄行情的資料夾不掃；命令列讀不到算沒掃完', async (t) => {
  const repo = tempDirFor(t);
  const history = tempDirFor(t);
  mkdirSync(join(repo, 'node_modules'));
  writeFileSync(join(repo, 'node_modules', 'x.js'), KEY);
  mkdirSync(join(repo, '.git'));
  writeFileSync(join(repo, '.git', 'config'), KEY);
  mkdirSync(join(repo, '.local', 'recordings'), { recursive: true });
  writeFileSync(join(repo, '.local', 'recordings', 'r.ndjson'), KEY);
  writeFileSync(join(repo, 'notes.txt'), `pasted ${KEY.slice(0, 10)}`);
  writeFileSync(join(history, 'ConsoleHost_history.txt'), `set-secret ${KEY}`);
  const match = matcher();
  let sent = '';
  const ask = async (tokens: string[]) => { sent += tokens.join('\n'); return tokens.flatMap((t, i) => (match(t) ? [i] : [])); };
  const got = await scanUserSide(repo, ask, { historyDirs: () => [history], commandLines: async () => ['node a.js', `x --key ${KEY}`], pathKey: currentPlatform().pathKey });
  assert.deepEqual(got, { found: 3, files: 2, unread: 0, processes: 2, hits: [], unreadPaths: [] });
  const blind = await scanUserSide(repo, ask, { historyDirs: () => [], commandLines: async () => undefined, pathKey: currentPlatform().pathKey });
  assert.equal(blind.unread, 1);
  assert.ok(!sent.includes('node a.js'), '只送像金鑰的字段，不送整行');
});

test('recording-summary：欄位與型別、狀態的值、量的單位、時區與延遲；不回代號與價格', () => {
  // 收到的時間：2026-12-02 09:00:01.000 台北 = 01:00:01Z。
  const r = Date.UTC(2026, 11, 2, 1, 0, 1) * 1000;
  const lines = [
    JSON.stringify({ r, e: 'tick_stk', d: JSON.stringify({ code: '2330', date: '2026/12/02', time: '09:00:00.500000', close: '1015.0', volume: 3, tick_type: 1, simtrade: false }) }),
    JSON.stringify({ r: r + 1_000_000, e: 'tick_stk', d: JSON.stringify({ code: '2317', date: '2026/12/02', time: '09:00:01.25', close: '210.5', volume: 2000, tick_type: 2, simtrade: true }) }),
    JSON.stringify({ r, e: 'bidask_stk', d: JSON.stringify({ code: '2330', date: '2026/12/02', time: '09:00:00.9', bid_price: ['1015.0'], bid_volume: [0, 1000] }) }),
    'not json',
  ];
  const s = summarizeRecording(lines);
  assert.equal(s.lines, 4);
  assert.equal(s.bad, 1);
  const tick = s.events['tick_stk']!;
  assert.equal(tick.count, 2);
  assert.deepEqual(tick.fields['close'], { string: 2 });
  assert.deepEqual(tick.fields['volume'], { integer: 2 });
  assert.deepEqual(tick.values['tick_type'], { '1': 1, '2': 1 });
  assert.deepEqual(tick.values['simtrade'], { false: 1, true: 1 });
  assert.deepEqual(tick.volume['volume'], { thousands: 0.5, zero: 0, n: 2 });
  assert.deepEqual(tick.time?.offsetHours, { '8': 2 });
  assert.deepEqual(tick.time?.fractionDigits, { '6': 1, '2': 1 });
  assert.deepEqual(tick.time?.latencyMs, { median: 500, p95: 750, n: 2 });
  assert.deepEqual(s.events['bidask_stk']!.fields['bid_volume'], { 'array<integer>': 1 });
  const text = JSON.stringify(s);
  for (const secretish of ['2330', '2317', '1015', '210.5']) assert.ok(!text.includes(secretish), `不回 ${secretish}`);
});

test('8-8 資源的摘要：閒著與在用分開（只算盤中）、一個核心的百分比、盤中超過 30 秒的空白、取樣失敗的筆數', () => {
  // 台北 09:00:00 = 01:00:00Z。
  const t0 = Date.UTC(2026, 11, 2, 1, 0, 0);
  const row = (s: number, devices: number, serverMb: number, cpuMs: number): ResourceRow => ({
    t: t0 + s * 1000, devices, server: { pid: 1, privateBytes: serverMb * 1024 * 1024, cpuMs }, shioaji: { pid: 2, privateBytes: 50 * 1024 * 1024, cpuMs: 0 },
    others: { count: 1, privateBytes: 10 * 1024 * 1024, cpuMs: 0 },
  });
  const failed: ResourceRow = { t: t0 + 95_000, devices: 1, others: { count: 0, privateBytes: 0, cpuMs: 0 }, failed: true };
  // 07:00 那一筆（還沒開盤）只算進整天的記憶體，不算進閒著與 CPU。
  const rows = [row(-7200, 0, 100, 0), row(0, 0, 40, 0), row(10, 0, 42, 50), row(20, 1, 60, 250), row(90, 1, 61, 300), failed];
  const s = summarizeResources(rows, 4);
  assert.deepEqual(s.periods.idle.totalMb, { max: 102, avg: 101, n: 2 });
  assert.deepEqual(s.periods.idle.cpuCorePct, { avg: 0.5, p95: 0.5 });
  assert.deepEqual(s.periods.inUse.cpuCorePct, { avg: 2, p95: 2 }, '20→90 秒超過 30 秒，那一段不算');
  assert.deepEqual(s.gaps, { count: 1, longestSeconds: 70, firstInSession: '09:00:00', lastInSession: '09:01:35' });
  assert.equal(s.failed, 1);
  assert.equal(s.samples, 6);
  assert.deepEqual({ max: s.allDayTotalMb?.max, n: s.allDayTotalMb?.n }, { max: 160, n: 5 });
});

test('8-5 逐根比對：一樣的、缺的、多的、價格與量不同的分開算；訂到之前與斷線那幾段的缺不算進比例；量差 1000 倍、差一分鐘、13:25 以後的線索', () => {
  const m = (hh: number, mm: number) => Date.UTC(2026, 11, 2, hh - 8, mm) * 1000;
  const bar = (start: number, close: number, volume: number): Bar => ({ type: 'bar', v: 0, instrument: 'TWSE:0000', interval: '1m', start, open: close, high: close, low: close, close, volume, final: true } as Bar);
  const history = [bar(m(8, 59), 99, 100), bar(m(9, 0), 100, 5000), bar(m(9, 1), 101, 2000), bar(m(9, 2), 102, 3000), bar(m(13, 29), 103, 9000), bar(m(9, 5), 105, 1000)];
  const live = [bar(m(9, 0), 100, 5000), bar(m(9, 1), 101, 2), bar(m(9, 3), 102, 3000), bar(m(9, 5), 104, 1000), bar(m(9, 10), 110, 1000)];
  const totals = newBarTotals();
  compareBars(live, history, totals, [[m(9, 2) + 1_000_000, m(9, 2) + 5_000_000]]);
  assert.deepEqual({ ...totals, sameRatio: Math.round(totals.sameRatio * 100) }, {
    same: 1, missing: 3, extra: 2, priceDiff: 1, volumeDiff: 1, beforeLive: 1, duringOutage: 1,
    hints: { afterClose: 1, volumeThousand: 1, shiftedMinute: 0 }, noTrade: 0, handover: 0, unexplained: { byHalfHour: {} }, sameRatio: 17,
  });
});

test('8-5 永豐補的量 0 空 K（含 13:25 起收盤集合競價那幾分鐘）與交接分鐘不算錯，也不算進比例；其餘的缺照台北時間每半小時分組', () => {
  const m = (hh: number, mm: number) => Date.UTC(2026, 11, 2, hh - 8, mm) * 1000;
  const bar = (start: number, close: number, volume: number, incomplete = false): Bar => ({ type: 'bar', v: 0, instrument: 'TWSE:0000', interval: '1m', start, open: close, high: close, low: close, close, volume, final: true, ...(incomplete ? { incomplete: true } : {}) } as Bar);
  const live = [bar(m(9, 0), 100, 300, true), bar(m(9, 1), 100, 5000)];
  const history = [bar(m(9, 0), 100, 5000), bar(m(9, 1), 100, 5000), bar(m(9, 31), 100, 0), bar(m(9, 45), 101, 2000), bar(m(10, 5), 100, 0), bar(m(13, 26), 100, 0)];
  const totals = newBarTotals();
  compareBars(live, history, totals);
  assert.equal(totals.noTrade, 3, '13:26 的量 0 也算沒成交（2026-12-08 曾先判成 13:25 以後、算進缺的）');
  assert.equal(totals.hints.afterClose, 0);
  assert.equal(totals.handover, 1);
  assert.equal(totals.priceDiff + totals.volumeDiff, 0);
  assert.deepEqual(totals.unexplained, { byHalfHour: { '09:30': 1 } });
  assert.equal(totals.sameRatio, 0.5, '一樣 1 根 ÷（一樣 1 + 沒原因的缺 1）');
});

test('8-5 收盤後補 K 抓回的整天 1 分 K 留給 compare-bars：14:00 起、今天、1 分 K 才留；存檔，重開後也讀得到（不再重抓，2026-12-08 額度不夠）', (t) => {
  const dir = tempDirFor(t);
  let now = Date.UTC(2026, 11, 8, 13 - 8, 50);
  const bars = [{ type: 'bar', instrument: 'TWSE:0000', interval: '1m', start: 1, open: 1, high: 1, low: 1, close: 1, volume: 1 } as Bar];
  const request = (instrument: string, day = '2026-12-08', interval = '1m') => ({ instrument: instrument as Bar['instrument'], interval, start: day, end: day });
  const keeper = createHistoryKeeper({ dir, enabled: true, nowMs: () => now });
  keeper.keep(request('TWSE:00001'), bars);
  assert.equal(keeper.load('2026-12-08').size, 0, '14:00 以前（盤中補正在看的那一檔）不是整天的，不留');
  now = Date.UTC(2026, 11, 8, 14 - 8, 1);
  keeper.keep(request('TWSE:00001'), bars);
  keeper.keep(request('TWSE:00002', '2026-12-05'), bars);
  keeper.keep(request('TWSE:00003', '2026-12-08', '1d'), bars);
  keeper.keep(request('TWSE:00004'), []);
  keeper.keep(request('TAIFEX:TXFR1'), bars);
  assert.deepEqual([...keeper.load('2026-12-08').keys()], ['TWSE:00001'], '台指期不留：compare-bars 只比台股');
  const reopened = createHistoryKeeper({ dir, enabled: true, nowMs: () => now });
  assert.deepEqual(reopened.load('2026-12-08').get('TWSE:00001'), bars);
  assert.equal(reopened.load('2026-12-09').size, 0);
  const off = createHistoryKeeper({ dir: join(dir, 'off'), enabled: false, nowMs: () => now });
  off.keep(request('TWSE:00001'), bars);
  assert.equal(off.load('2026-12-08').size, 0, '沒加 --measure 不留');
});

const schema = (props: Record<string, unknown>) => ({ type: 'object', properties: props });
test('握手：/openapi.json 和轉接器以為的格式一樣時沒有差異；少了欄位、型別不同、多的欄位、少了路徑都列出來', () => {
  const doc = {
    openapi: '3.1.0',
    components: { schemas: { Info: schema({ simulation: { type: 'boolean' }, version: { type: 'string' }, agent_harness: schema({ enabled: { type: 'boolean' }, mode: { type: 'string' }, bootstrap: { type: 'string' } }) }) } },
    paths: {
      '/api/v1/health': { get: {} },
      '/api/v1/info': { get: { responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/Info' } } } } } } },
      '/api/v1/auth/usage': { get: { responses: { '200': { content: { 'application/json': { schema: schema({ connections: { type: 'integer' }, bytes: { type: 'integer' }, limit_bytes: { type: 'string' } }) } } } } } },
      '/api/v1/order/place': { post: {} },
    },
  };
  const diffs = diffOpenApi(doc);
  assert.deepEqual(diffs.filter((d) => d.where !== 'GET /api/v1/auth/usage' && d.where !== 'GET /api/v1/info').map((d) => `${d.where}|${d.kind}`).sort(), [
    'GET /api/v1/apps|missing', 'GET /api/v1/data/contracts/{code}/info|missing', 'GET /api/v1/data/contracts|missing', 'GET /api/v1/datastore/status|missing', 'GET /api/v1/stream/data|missing', 'GET /api/v1/watchlist|missing', 'POST /api/v1/data/kbars|missing', 'POST /api/v1/data/snapshots|missing',
    'POST /api/v1/stream/subscribe|missing', 'POST /api/v1/stream/unsubscribe|missing',
  ]);
  assert.deepEqual(diffs.filter((d) => d.where === 'GET /api/v1/info'), [{ where: 'GET /api/v1/info', part: 'response', field: 'version', kind: 'extra', actual: 'string' }]);
  assert.deepEqual(diffs.filter((d) => d.where === 'GET /api/v1/auth/usage').map((d) => `${d.field}|${d.kind}|${d.expected ?? ''}|${d.actual ?? ''}`), [
    'limit_bytes|type|integer|string', 'remaining_bytes|missing|integer|',
  ]);
  assert.deepEqual(otherPaths(doc), { count: 1, upload: 0, order: 1, watched: [] });
  assert.deepEqual(otherPaths({ paths: { ...doc.paths, '/api/v1/data/scanner': {}, '/api/v1/x': {} } }).watched, ['/api/v1/data/scanner']);
});

test('自選股第 5 段：responseFields 攤平一條路徑 200 回應的欄位名稱與型別（$ref、陣列）', () => {
  const doc = {
    components: { schemas: { Watchlist: schema({ id: { type: 'integer' }, name: { type: 'string' }, contracts: { type: 'array', items: schema({ code: { type: 'string' } }) } }) } },
    paths: { '/api/v1/watchlist': { get: { responses: { '200': { content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Watchlist' } } } } } } } } },
  };
  assert.deepEqual(responseFields(doc, 'GET', '/api/v1/watchlist'), ['[].id: integer', '[].name: string', '[].contracts[].code: string']);
  assert.deepEqual(responseFields(doc, 'GET', '/api/v1/nope'), []);
});

test('握手：好幾種裡選一種（oneOf）時，選欄位最像的那一個比（台股與美股的快照、一般與組合的商品）', () => {
  const tw = { allOf: [schema({ datetime: { type: 'string' }, code: { type: 'string' } }), schema({ region: { type: 'string' } })] };
  const us = schema({ symbol: { type: 'string' }, region: { type: 'string' } });
  const combo = schema({ legs: { type: 'array', items: schema({ code: { type: 'string' } }) } });
  // 真的文件裡 exchange、security_type 是 allOf[{$ref 到 enum 字串}, {只有說明}]：要當成字串，不是物件。
  const ref = schema({ code: { type: 'string' }, exchange: { allOf: [{ $ref: '#/components/schemas/Exchange' }, { description: 'TSE, OTC' }] }, security_type: { allOf: [{ type: 'string', enum: ['STK'] }, { description: 'type' }] } });
  const doc = { components: { schemas: { Exchange: { type: 'string', enum: ['TSE', 'OTC'] } } }, paths: { '/api/v1/data/snapshots': { post: {
    requestBody: { content: { 'application/json': { schema: schema({ contracts: { type: 'array', items: { oneOf: [combo, ref] } } }) } } },
    responses: { '200': { content: { 'application/json': { schema: { type: 'array', items: { oneOf: [tw, us] } } } } } },
  } } } };
  const diffs = diffOpenApi(doc).filter((d) => d.where === 'POST /api/v1/data/snapshots');
  assert.deepEqual(diffs.filter((d) => d.part === 'request'), [], '一般商品那一種對得上（allOf 的字串 enum 也對得上）');
  assert.ok(diffs.some((d) => d.part === 'response' && d.field === '[].open' && d.kind === 'missing'), '選了台股那一種，少的照樣列出來');
  assert.ok(!diffs.some((d) => d.field === '[].symbol'), '沒有選美股那一種');
});

test('recording-summary 一行一行加：和一次給全部的結果一樣', () => {
  const r = Date.UTC(2026, 11, 2, 1, 0, 1) * 1000;
  const lines = [0, 1, 2].map((i) => JSON.stringify({ r: r + i, e: 'tick_stk', d: JSON.stringify({ date: '2026/12/02', time: '09:00:00.5', volume: i * 1000 }) }));
  const s = createRecordingSummarizer();
  for (const line of lines) s.add(line);
  assert.deepEqual(s.result(), summarizeRecording(lines));
});

test('8-8 這台電腦的取樣與命令列：真的跑（各作業系統的 CI 各跑自己的那一版）', { timeout: 120_000 }, async () => {
  const measure = currentPlatform().measure;
  const sampler = measure.sampler();
  try {
    const got = await sampler.sample(process.pid);
    assert.ok(got, '取樣沒有回');
    const me = got.list.find((p) => p.pid === process.pid);
    assert.ok(me && me.privateBytes > 0 && me.cpuMs >= 0, JSON.stringify(got.list.slice(0, 3)));
    const again = await sampler.sample(process.pid);
    assert.ok(again, '第二次也要回（常駐的那一個）');
  } finally {
    sampler.close();
  }
  const lines = await measure.commandLines();
  assert.ok(lines && lines.some((l) => l.includes('node')), '命令列讀得到自己');
});
