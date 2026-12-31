// 送給裝置的 K 線歷史（reader-worker.ts 直接把資料庫的一列填進二進位）要和「先做成一根一根的 Bar、再用 encodeBars 編」一個位元組都不差
// （docs/tasks/results/linux-host.md〈打開 K 線變快〉）。對照的那一份在這裡：照原本的寫法，直接從同一個資料庫讀。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { decodeBars, encodeBars, localTextToMicros } from '@istock/model';
import type { InstrumentId } from '@istock/model';
import { rowToBar } from '../src/storage/market-db.ts';
import type { BarQuery } from '../src/storage/market-db.ts';
import type { ReaderInit, ReaderResponse, ReadRequest } from '../src/storage/protocol.ts';
import type { StorageOptions } from '../src/storage/storage.ts';
import { openTestStorage, tempDir } from './harness.ts';

interface Row {
  instrument: InstrumentId; interval: string; start: number; day: string; ts: number; open: number; high: number; low: number; close: number;
  volume: number; turnover: number | null; adjusted: number; source: string; incomplete: number;
}
const ALL = { from: 0, to: Number.MAX_SAFE_INTEGER };
const MINUTE = 60_000_000;
const text = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** 固定種子的亂數：失敗時重跑得出同一份。 */
function random(seed: number) {
  let state = seed >>> 0;
  const next = () => { state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0; return state / 2 ** 32; };
  return { next, int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)), pick: <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]! };
}

const row = (instrument: InstrumentId, start: number, extra: Partial<Row> = {}): Row => ({
  instrument, interval: '1m', start, day: '2026-12-01', ts: start + 59_000_000, open: 1_000_000, high: 1_005_000, low: 995_000, close: 1_001_000,
  volume: 12, turnover: 12_012_000, adjusted: 0, source: 'sinopac', incomplete: 0, ...extra,
});

/** 直接寫進資料庫（寫入的程式會擋掉的樣子也要比）。 */
function insert(dir: string, table: 'bar' | 'bar_live', rows: readonly Row[]) {
  const db = new DatabaseSync(join(dir, 'market.sqlite'));
  const extra = table === 'bar' ? ', adjusted, source' : '';
  const statement = db.prepare(`INSERT INTO ${table} (instrument, interval, start, trading_day, ts, open, high, low, close, volume, turnover, incomplete${extra})
    VALUES (${Array(table === 'bar' ? 14 : 12).fill('?').join(', ')})`);
  db.exec('BEGIN');
  for (const r of rows) {
    statement.run(r.instrument, r.interval, r.start, r.day, r.ts, r.open, r.high, r.low, r.close, r.volume, r.turnover, r.incomplete, ...(table === 'bar' ? [r.adjusted, r.source] : []));
  }
  db.exec('COMMIT');
  db.close();
}

/** 對照：原本的寫法。 */
function before(dir: string, query: BarQuery, maxRows: number): Buffer {
  const db = new DatabaseSync(join(dir, 'market.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare(`SELECT * FROM ${query.live ? 'bar_live' : 'bar'} WHERE instrument = ? AND interval = ? AND start >= ? AND start < ? ORDER BY start LIMIT ?`)
      .all(query.instrument, query.interval, query.from, query.to, maxRows);
    const bars = rows.map((r) => rowToBar(r as Record<string, unknown>));
    const mixed = bars.some((b) => b.source !== bars[0]!.source);
    return Buffer.from(encodeBars(mixed ? bars.map((b) => ({ ...b, source: 'core' })) : bars));
  } finally { db.close(); }
}

async function open(t: TestContext, options: Partial<StorageOptions> = {}) {
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir, ...options });
  const maxRows = options.readMaxRows ?? 50_000;
  return {
    dir, storage,
    put: (rows: readonly Row[], table: 'bar' | 'bar_live' = 'bar') => insert(dir, table, rows),
    /** 逐位元組比，回傳讀到幾根。 */
    async same(query: BarQuery, what: string): Promise<number> {
      const expected = before(dir, query, maxRows);
      const got = await storage.readBarsEncoded(query);
      assert.ok(got.bytes, what);
      assert.ok(expected.equals(got.bytes), `${what}：位元組不一樣`);
      assert.equal(got.rows, decodeBars(expected).length, what);
      return got.rows;
    },
  };
}

test('打開 K 線的那一包和原本的編法一個位元組都不差：空的、一根、缺成交金額、量是 0、很大的數字、幾個來源、還原標記、即時合成的', async (t) => {
  const s = await open(t);
  const start = localTextToMicros('2026-12-01T09:00:00', 'TWSE');
  const rows = (id: InstrumentId, ...extra: Partial<Row>[]) => { s.put(extra.map((e, i) => row(id, start + i * MINUTE, e))); return { instrument: id, interval: '1m' as const, ...ALL }; };

  assert.equal(await s.same({ instrument: 'TWSE:00009999', interval: '1m', ...ALL }, '空的'), 0);
  assert.equal(await s.same(rows('TWSE:00001101', {}), '一根'), 1);
  assert.equal(await s.same(rows('TWSE:00001102', { turnover: null }, {}, { turnover: 0 }, { turnover: null }), '缺成交金額'), 4);
  assert.equal(await s.same(rows('TWSE:00001103', { volume: 0, turnover: 0 }, { volume: 0, turnover: null }), '量是 0'), 2);
  const big = Number.MAX_SAFE_INTEGER;
  assert.equal(await s.same(rows('TWSE:00001104', { open: big, high: big, low: -big, close: 0, volume: big, turnover: big, ts: big }, { open: -1, low: -2 }), '很大與負的數字'), 2);
  assert.equal(await s.same(rows('TWSE:00001108', { incomplete: 1 }, {}), '只收到一部分的那一根'), 2);

  // 很多根：比一段（1,000 根）多好幾段；一根緊接著一根（差 1 微秒），接下一段時一根都不能漏。
  assert.equal(await s.same(rows('TWSE:00001109', ...Array.from({ length: 5_000 }, (_, i) => ({ start: start + i, open: i, close: 5_000 - i, turnover: i % 7 ? i * 1_000 : null }))), '很多根'), 5_000);

  // 來源：都一樣時照寫；有兩種以上時寫 core，不管不一樣的在哪一根。
  const sourceOf = async (query: BarQuery) => decodeBars((await s.storage.readBarsEncoded(query)).bytes!)[0]!.source;
  for (const [id, sources, want] of [
    ['TWSE:00002001', ['exchange', 'exchange'], 'exchange'], ['TWSE:00002002', ['sinopac', 'sinopac', 'core'], 'core'], ['TWSE:00002003', ['core', 'sinopac'], 'core'],
    ['TWSE:00002004', ['kbars', 'exchange', 'kbars'], 'core'], ['TWSE:00002005', ['a', 'b', 'c', 'c'], 'core'],
  ] as const) {
    const query = rows(id, ...sources.map((source) => ({ source })));
    await s.same(query, `來源 ${sources.join('、')}`);
    assert.equal(await sourceOf(query), want, id);
  }

  // 還原標記：整包都有就寫；有的有、有的沒有，原本就不送，錯誤也一樣。
  await s.same(rows('TWSE:00001105', { adjusted: 1 }, { adjusted: 1 }), '都有還原標記');
  for (const [id, first, rest] of [['TWSE:00001106', 0, [1, 0]], ['TWSE:00001107', 1, [0, 0]], ['TWSE:00001110', 0, [0, 1]]] as const) {
    const query = rows(id, { adjusted: first }, ...rest.map((adjusted) => ({ adjusted })));
    let why = '';
    try { before(s.dir, query, 50_000); } catch (error) { why = text(error); }
    assert.match(why, /adjusted/);
    await assert.rejects(s.storage.readBarsEncoded(query), (error) => text(error).includes(why), id);
  }

  // 即時合成的那一份：沒有來源與還原標記兩欄。
  s.put([row('TWSE:00001101', start, { close: 7 }), row('TWSE:00001101', start + MINUTE, { turnover: null, incomplete: 1 })], 'bar_live');
  assert.equal(await s.same({ instrument: 'TWSE:00001101', interval: '1m', ...ALL, live: true }, '即時合成的'), 2);
});

test('打開 K 線的那一包和原本的編法一個位元組都不差：台股、ETF、指數、期貨夜盤、美股各種行情的亂數（每段的大小、上限、起訖都換）', async (t) => {
  const markets: { id: InstrumentId; first: string; price: [number, number]; tick: number; sources: string[]; intervals: ('1m' | '1d')[] }[] = [
    { id: 'TWSE:00002330', first: '2026-11-02T09:00:00', price: [5_000_000, 25_000_000], tick: 50_000, sources: ['sinopac', 'core'], intervals: ['1m', '1d'] },
    { id: 'TWSE:00000050', first: '2026-11-02T09:00:00', price: [400_000, 900_000], tick: 500, sources: ['sinopac'], intervals: ['1m'] },
    { id: 'TWSE:0000IX', first: '2026-11-02T09:00:00', price: [200_000_000, 300_000_000], tick: 100, sources: ['core'], intervals: ['1m'] },
    { id: 'TAIFEX:TXFR1', first: '2026-11-02T15:00:00', price: [200_000_000, 300_000_000], tick: 10_000, sources: ['sinopac', 'core'], intervals: ['1m'] },
    { id: 'US:AAPL', first: '2026-11-02T22:30:00', price: [1, 5_000_000], tick: 1, sources: ['tiingo', 'sinopac'], intervals: ['1m', '1d'] },
  ];
  const r = random(20_261_231);
  const data: Row[] = [];
  for (const m of markets) {
    for (const interval of m.intervals) {
      let start = localTextToMicros(m.first, 'TWSE');
      let day = m.first.slice(0, 10);
      for (let i = 0; i < 320; i++) {
        // 中間會跳過幾分鐘、跳到隔天；夜盤的交易日和日曆天不同，同一個交易日也可能分成兩段。
        start += interval === '1d' ? 1440 * MINUTE : r.next() < 0.02 ? r.int(60, 2000) * MINUTE : r.int(1, 3) * MINUTE;
        if (interval === '1d' || r.next() < 0.02) day = new Date(Date.parse(`${day}T00:00:00Z`) + r.int(1, 3) * 86_400_000).toISOString().slice(0, 10);
        const price = () => r.int(Math.ceil(m.price[0] / m.tick), Math.floor(m.price[1] / m.tick)) * m.tick;
        data.push(row(m.id, start, {
          interval, day, ts: start + r.int(0, 59_999_999), open: price(), high: price(), low: price(), close: price(),
          volume: r.next() < 0.1 ? 0 : r.int(1, 50_000_000), turnover: r.next() < 0.1 ? null : r.int(0, 2 ** 45), source: r.pick(m.sources), incomplete: r.next() < 0.05 ? 1 : 0,
        }));
      }
    }
  }
  let compared = 0;
  // 一段幾根、最多幾根：剛好整除、差一根、一段一根、上限在一段的中間。
  for (const [readChunkRows, readMaxRows] of [[1000, 50_000], [1, 50_000], [64, 320], [64, 319], [64, 321], [50, 120], [320, 320], [7, 1]] as const) {
    const s = await open(t, { readChunkRows, readMaxRows });
    s.put(data);
    for (const m of markets) {
      for (const interval of m.intervals) {
        const mine = data.filter((d) => d.instrument === m.id && d.interval === interval);
        const ranges: [number, number][] = [[ALL.from, ALL.to], [mine[0]!.start, mine.at(-1)!.start], [mine[0]!.start + 1, mine.at(-1)!.start + 1]];
        for (let i = 0; i < 5; i++) { const a = r.int(0, 319); const b = r.int(a, 319); ranges.push([mine[a]!.start, mine[b]!.start + r.int(0, 1)]); }
        for (const [from, to] of ranges) {
          const what = `${m.id} ${interval} 一段 ${readChunkRows} 根、最多 ${readMaxRows} 根，${from}～${to}`;
          const inRange = mine.filter((d) => d.start >= from && d.start < to).length;
          assert.equal(await s.same({ instrument: m.id, interval, from, to }, what), Math.min(inRange, readMaxRows), what);
          const { truncated } = await s.storage.readBarsEncoded({ instrument: m.id, interval, from, to });
          assert.equal(truncated, inRange > readMaxRows, what);
          compared++;
        }
        // 伺服器自己用的讀法（不編成二進位）也走同一個迴圈：一段一段送，接起來一根不多、一根不少。
        const { bars, truncated } = await s.storage.readBars({ instrument: m.id, interval, ...ALL });
        assert.deepEqual(bars.map((b) => [b.start, b.close]), mine.slice(0, readMaxRows).map((d) => [d.start, d.close]), `${m.id} ${interval} 一段 ${readChunkRows} 根`);
        assert.equal(truncated, mine.length > readMaxRows);
      }
    }
    await s.storage.close();
  }
  assert.equal(compared, 8 * 7 * 8);
});

test('打開 K 線讀到一半：之後才寫進去的不會混進來；取消就停在那一段，不送，交易結束、連線放掉', async (t) => {
  const buffer = new SharedArrayBuffer(8);
  const view = new Int32Array(buffer);
  const waiting = async () => { const end = Date.now() + 10_000; while (Atomics.load(view, 1) !== 1) { if (Date.now() > end) throw new Error('讀取沒有停在關卡前面'); await new Promise((done) => { setTimeout(done, 2); }); } };
  const open1 = () => { Atomics.store(view, 0, 1); Atomics.notify(view, 0); };
  const s = await open(t, { readChunkRows: 50, readerGate: buffer });
  const start = localTextToMicros('2026-12-01T09:00:00', 'TWSE');
  const query: BarQuery = { instrument: 'TWSE:00002330', interval: '1m', ...ALL };
  s.put(Array.from({ length: 170 }, (_, i) => row('TWSE:00002330', start + i * MINUTE, { close: i })));

  const expected = before(s.dir, query, 50_000);
  const reading = s.storage.readBarsEncoded(query);
  await waiting();
  s.put(Array.from({ length: 30 }, (_, i) => row('TWSE:00002330', start + (170 + i) * MINUTE)));
  assert.equal((await s.storage.checkpoint('market', 'TRUNCATE')).busy, 1, '讀取的交易還開著');
  open1();
  const whole = await reading;
  assert.equal(whole.rows, 170);
  assert.ok(expected.equals(whole.bytes!), '讀的是開始讀那一刻的');

  Atomics.store(view, 0, 0);
  const controller = new AbortController();
  const stopped = s.storage.readBarsEncoded(query, { signal: controller.signal });
  await waiting();
  controller.abort();
  open1();
  const result = await stopped;
  assert.deepEqual([result.cancelled, result.rows, result.bytes], [true, 50, undefined]);
  assert.equal(s.storage.readerConnections, 0);
  assert.equal((await s.storage.checkpoint('market', 'TRUNCATE')).busy, 0);
});

test('讀 K 線一段一段算：每一段都停下來看一次取消，編成二進位的和伺服器自己用的都一樣', async (t) => {
  const s = await open(t);
  const start = localTextToMicros('2026-12-01T09:00:00', 'TWSE');
  s.put(Array.from({ length: 170 }, (_, i) => row('TWSE:00002330', start + i * MINUTE)));
  // 段數與每一段的大小在外面看不到：直接開讀取的背景執行緒。
  const worker = new Worker(new URL('../src/storage/reader-worker.ts', import.meta.url), { workerData: { dir: s.dir, busyTimeoutMs: 5000 } satisfies ReaderInit });
  t.after(() => worker.terminate());
  let id = 0;
  const ask = (chunkRows: number, maxRows: number, encoded: boolean) => new Promise<{ sizes: number[]; chunks: number; rows: number; truncated: boolean }>((resolve, reject) => {
    const sizes: number[] = [];
    const mine = ++id;
    const listen = (message: ReaderResponse) => {
      if (message.type === 'ready' || message.id !== mine) return;
      if (message.type === 'read-chunk') { sizes.push(message.bars.length); return; }
      worker.off('message', listen);
      if (message.type === 'read-error') reject(new Error(message.error.message)); else resolve({ sizes, chunks: message.chunks, rows: message.rows, truncated: message.truncated });
    };
    worker.on('message', listen);
    worker.postMessage({ type: 'read', id: mine, query: { instrument: 'TWSE:00002330', interval: '1m', ...ALL }, maxRows, chunkRows, cancel: new SharedArrayBuffer(4), encoded } satisfies ReadRequest);
  });
  for (const [chunkRows, maxRows, sizes] of [[50, 1000, [50, 50, 50, 20]], [85, 1000, [85, 85]], [50, 120, [50, 50, 20]], [50, 100, [50, 50]], [200, 1000, [170]]] as const) {
    const rows = sizes.reduce((sum, n) => sum + n, 0);
    const truncated = rows < 170;
    assert.deepEqual(await ask(chunkRows, maxRows, false), { sizes, chunks: sizes.length, rows, truncated }, `一段 ${chunkRows} 根、最多 ${maxRows} 根`);
    assert.deepEqual(await ask(chunkRows, maxRows, true), { sizes: [], chunks: sizes.length, rows, truncated }, `二進位，一段 ${chunkRows} 根、最多 ${maxRows} 根`);
  }
});
