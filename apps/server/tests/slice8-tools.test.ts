// 第 8 段在雲端驗得到的部分：check-secrets 的掃描（8-2）、recording-summary、資源的摘要（8-8）、1 分 K 的逐根比對（8-5）、
// 握手的介面比對。預期值都是手寫的字面值。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diffOpenApi, otherPaths } from '@istock/adapter-sinopac';
import type { Bar } from '@istock/sdk';
import { countIn, fragments, hashedMatcher, hashFragment, newSalt, plainMatcher, scanPaths, variants, WINDOW } from '../src/admin/secret-scan.ts';
import { scanUserSide } from '../src/admin/user-scan.ts';
import { summarizeRecording } from '../src/recording/summary.ts';
import { summarizeResources } from '../src/sources/resources.ts';
import type { ResourceRow } from '../src/sources/resources.ts';
import { compareBars, newBarTotals } from '../src/sources/sinopac.ts';

// 每次隨機產生的假金鑰（32 個 base58 的字）。
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'; // leak-ok: base58 的字母表，不是金鑰
const KEY = [...randomBytes(32)].map((b) => B58[b % 58]).join(''); // leak-ok: 每次隨機產生的假金鑰

function tempDirFor(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'istock-s8-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('8-2 片段：金鑰的前 10 個字、中間任何 10 個字、base64 與網址編碼的寫法都找得到；9 個字以下與別的字找不到', () => {
  const match = plainMatcher(fragments([KEY]));
  assert.equal(countIn(`client PYAPI/${KEY.slice(0, 10)}/x`, match), 1, 'shioaji 標準錯誤那種：前 10 個字');
  assert.equal(countIn(`...${KEY.slice(7, 17)}...`, match), 1);
  assert.equal(countIn(`Authorization: Basic ${Buffer.from(`user:${KEY}`).toString('base64')}`, match), 1, '和別的字一起編成 base64');
  assert.equal(countIn(`x=${encodeURIComponent(`${KEY}/`)}`, match), 1);
  assert.equal(countIn(KEY.slice(0, 9), match), 0);
  assert.equal(countIn('AbCdEfGhIjKlMnOpQrStUvWxYz0123456789', match), 0);
  assert.equal(countIn(`${KEY} and again ${KEY}`, match), 2, '兩段各算一處');
  assert.ok(variants(KEY).every((v) => v.length >= WINDOW));
});

test('8-2 加鹽的雜湊：和直接比對的結果一樣；換一個鹽就對不上', () => {
  const set = fragments([KEY]);
  const salt = newSalt();
  const hashes = new Set([...set].map((f) => hashFragment(salt, f)));
  const text = `log line ${KEY.slice(3, 15)} end`;
  assert.equal(countIn(text, hashedMatcher(salt, hashes)), countIn(text, plainMatcher(set)));
  assert.equal(countIn(text, hashedMatcher(newSalt(), hashes)), 0);
  assert.ok(![...hashes].some((h) => h.includes(KEY.slice(0, WINDOW))));
});

test('8-2 掃檔：大檔分段也找得到跨段的；讀不到的檔算沒讀到；略過的不算', (t) => {
  const dir = tempDirFor(t);
  const big = Buffer.alloc(9 * 1024 * 1024, 0x20);
  big.write(KEY.slice(0, 12), 8 * 1024 * 1024 - 5, 'latin1');
  writeFileSync(join(dir, 'big.bin'), big);
  mkdirSync(join(dir, 'skip'));
  writeFileSync(join(dir, 'skip', 'a.log'), KEY);
  writeFileSync(join(dir, 'clean.log'), 'nothing here at all');
  const result = scanPaths([dir], plainMatcher(fragments([KEY])), (p) => p.endsWith('skip'));
  assert.deepEqual(result, { found: 1, files: 2, unread: 0 });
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
  const salt = newSalt();
  const match = hashedMatcher(salt, new Set([...fragments([KEY])].map((f) => hashFragment(salt, f))));
  const got = await scanUserSide(repo, match, { historyDirs: () => [history], commandLines: async () => ['node a.js', `x --key ${KEY}`] });
  assert.deepEqual(got, { found: 3, files: 2, unread: 0, processes: 2 });
  const blind = await scanUserSide(repo, match, { historyDirs: () => [], commandLines: async () => undefined });
  assert.equal(blind.unread, 1);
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

test('8-8 資源的摘要：閒著與在用分開、一個核心的百分比、盤中超過 30 秒的空白', () => {
  // 台北 09:00:00 = 01:00:00Z。
  const t0 = Date.UTC(2026, 11, 2, 1, 0, 0);
  const row = (s: number, devices: number, serverMb: number, cpuMs: number): ResourceRow => ({
    t: t0 + s * 1000, devices, server: { pid: 1, privateBytes: serverMb * 1024 * 1024, cpuMs }, shioaji: { pid: 2, privateBytes: 50 * 1024 * 1024, cpuMs: 0 },
    others: { count: 1, privateBytes: 10 * 1024 * 1024, cpuMs: 0 },
  });
  const rows = [row(0, 0, 40, 0), row(10, 0, 42, 50), row(20, 1, 60, 250), row(90, 1, 61, 300)];
  const s = summarizeResources(rows, 4);
  assert.deepEqual(s.periods.idle.totalMb, { max: 102, avg: 101, n: 2 });
  assert.deepEqual(s.periods.idle.cpuCorePct, { avg: 0.5, p95: 0.5 });
  assert.deepEqual(s.periods.inUse.cpuCorePct, { avg: 2, p95: 2 }, '20→90 秒超過 30 秒，那一段不算');
  assert.deepEqual(s.gaps, { count: 1, longestSeconds: 70, firstInSession: '09:00:00', lastInSession: '09:01:30' });
});

test('8-5 逐根比對：一樣的、缺的、多的、價格與量不同的分開算；量差 1000 倍、差一分鐘、13:25 以後的線索', () => {
  const m = (hh: number, mm: number) => Date.UTC(2026, 11, 2, hh - 8, mm) * 1000;
  const bar = (start: number, close: number, volume: number): Bar => ({ type: 'bar', v: 0, instrument: 'TWSE:0000', interval: '1m', start, open: close, high: close, low: close, close, volume, final: true } as Bar);
  const history = [bar(m(9, 0), 100, 5000), bar(m(9, 1), 101, 2000), bar(m(9, 2), 102, 3000), bar(m(13, 29), 103, 9000), bar(m(9, 5), 105, 1000)];
  const live = [bar(m(9, 0), 100, 5000), bar(m(9, 1), 101, 2), bar(m(9, 3), 102, 3000), bar(m(9, 5), 104, 1000), bar(m(9, 10), 110, 1000)];
  const totals = newBarTotals();
  compareBars(live, history, totals);
  assert.deepEqual({ ...totals, sameRatio: Math.round(totals.sameRatio * 100) }, {
    same: 1, missing: 2, extra: 2, priceDiff: 1, volumeDiff: 1,
    hints: { afterClose: 1, volumeThousand: 1, shiftedMinute: 0 }, sameRatio: 14,
  });
});

const schema = (props: Record<string, unknown>) => ({ type: 'object', properties: props });
test('握手：/openapi.json 和轉接器以為的格式一樣時沒有差異；少了欄位、型別不同、多的欄位、少了路徑都列出來', () => {
  const doc = {
    openapi: '3.1.0',
    components: { schemas: { Info: schema({ simulation: { type: 'boolean' }, version: { type: 'string' } }) } },
    paths: {
      '/api/v1/health': { get: {} },
      '/api/v1/info': { get: { responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/Info' } } } } } } },
      '/api/v1/auth/usage': { get: { responses: { '200': { content: { 'application/json': { schema: schema({ connections: { type: 'integer' }, bytes: { type: 'integer' }, limit_bytes: { type: 'string' } }) } } } } } },
      '/api/v1/order/place': { post: {} },
    },
  };
  const diffs = diffOpenApi(doc);
  assert.deepEqual(diffs.filter((d) => d.where !== 'GET /api/v1/auth/usage' && d.where !== 'GET /api/v1/info').map((d) => `${d.where}|${d.kind}`).sort(), [
    'GET /api/v1/data/contracts|missing', 'GET /api/v1/stream/data|missing', 'POST /api/v1/data/kbars|missing', 'POST /api/v1/data/snapshots|missing',
    'POST /api/v1/stream/subscribe|missing', 'POST /api/v1/stream/unsubscribe|missing',
  ]);
  assert.deepEqual(diffs.filter((d) => d.where === 'GET /api/v1/info'), [{ where: 'GET /api/v1/info', part: 'response', field: 'version', kind: 'extra', actual: 'string' }]);
  assert.deepEqual(diffs.filter((d) => d.where === 'GET /api/v1/auth/usage').map((d) => `${d.field}|${d.kind}|${d.expected ?? ''}|${d.actual ?? ''}`), [
    'limit_bytes|type|integer|string', 'remaining_bytes|missing|integer|',
  ]);
  assert.deepEqual(otherPaths(doc), { count: 1, upload: 0, order: 1 });
});
