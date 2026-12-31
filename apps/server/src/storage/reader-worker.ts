// K 線歷史讀取的背景執行緒（docs/tasks/skeleton.md 3a 第 6 點）：每個請求另開一條唯讀的連線，在一個短的交易裡一段一段讀（iterate()）。
// - 一次最多 💡 50,000 列；多的不讀，回 truncated。
// - 每讀完一段（💡 1,000 列）就把那一段送回主執行緒，看一次取消的旗子：取消了就在下一段之前停下、結束交易、放掉連線（不然 WAL 回收不了）。
//   最後的結果在連線放掉之後才送。
// - 測試用的關卡（gate）：關著的時候讀完一段就停住（交易還開著），主執行緒照樣送報價。
// - encoded：送給裝置的 K 線歷史。照樣一段一段讀、每段看取消的旗子，但不送回 Bar，讀完在這裡編成草案 6.4 的二進位，
//   用可轉移的 ArrayBuffer 整包送回（主執行緒不再做結構化複製與編碼；第 3 段獨立查核的 S9）。
//   資料庫的一列直接填進二進位的欄，不先做成一根一根的 Bar：低功耗的主機上，做那些物件比讀資料庫慢很多倍
//   （docs/tasks/results/linux-host.md〈打開 K 線變快〉）。內容要和 encodeBars 編的一模一樣（tests/bars-encoded.test.ts 逐位元組比）。
import '../markets.ts';
import { parentPort, workerData } from 'node:worker_threads';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import { encodeTable } from '@istock/model';
import { rowToBar } from './market-db.ts';
import type { Bar } from '@istock/model';
import type { BarQuery } from './market-db.ts';
import type { ReaderInit, ReaderResponse, ReadRequest } from './protocol.ts';
import { errorInfo } from './protocol.ts';

const init = workerData as ReaderInit;
const port = parentPort!;
const post = (message: ReaderResponse) => port.postMessage(message);
const gate = init.gate ? new Int32Array(init.gate) : undefined;
const path = join(init.dir, 'market.sqlite');

async function waitGate() {
  if (!gate) return;
  while (Atomics.load(gate, 0) === 0) {
    Atomics.store(gate, 1, 1);
    const waiting = Atomics.waitAsync(gate, 0, 0, 1000);
    if (waiting.async) await waiting.value;
  }
  Atomics.store(gate, 1, 0);
}

/** 二進位的每一欄（順序和 encodeBars 一樣）→ 資料表的欄。 */
const COLUMNS = [
  ['start', 'start'], ['tradingDay', 'trading_day'], ['open', 'open'], ['high', 'high'], ['low', 'low'], ['close', 'close'],
  ['volume', 'volume'], ['turnover', 'turnover'], ['ts', 'ts'],
] as const;
const DAY_COLUMN = 1;
/** 每一根都要看的兩欄，接在數字欄後面讀：來源（即時合成的那一份沒有這兩欄，source 是 core：rowToBar）、還原標記。 */
const SOURCE_COLUMN = COLUMNS.length;
const ADJUSTED_COLUMN = SOURCE_COLUMN + 1;
const selected = (live: boolean | undefined) => [...COLUMNS.map(([, column]) => column), ...(live ? ["'core'", '0'] : ['source', 'adjusted'])].join(', ');

/** 收一列一列的陣列（照 selected 的順序），最後編成二進位。 */
function barTable(query: BarQuery) {
  let room = 1024;
  let columns = COLUMNS.map(() => new Float64Array(room));
  let rows = 0;
  let day: unknown;
  let dayNumber = 0;
  let source: unknown;
  let adjusted = false;
  let mixedAdjusted = false;
  return {
    add(row: readonly unknown[]) {
      if (rows === room) {
        room *= 2;
        columns = columns.map((old) => { const wider = new Float64Array(room); wider.set(old); return wider; });
      }
      // 同一天的幾百列只換算一次。
      if (row[DAY_COLUMN] !== day) { day = row[DAY_COLUMN]; dayNumber = Number(String(day).replaceAll('-', '')); }
      for (let c = 0; c < COLUMNS.length; c++) columns[c]![rows] = c === DAY_COLUMN ? dayNumber : (row[c] as number | null) ?? NaN;
      const isAdjusted = Boolean(Number(row[ADJUSTED_COLUMN]));
      if (rows === 0) { source = row[SOURCE_COLUMN]; adjusted = isAdjusted; }
      else {
        // 同一段裡有幾個來源（歷史回補的、伺服器自己合成的）時，交給裝置的那份 source 一律寫 core（伺服器合起來的）：
        // 二進位的格式一批只有一個 source，裝置也用不到每一根的來源。
        if (row[SOURCE_COLUMN] !== source) source = 'core';
        if (isAdjusted !== adjusted) mixedAdjusted = true;
      }
      rows++;
    },
    /** 自己佔一整個 ArrayBuffer，可以直接轉移。 */
    encode(): ArrayBuffer {
      if (mixedAdjusted) throw new Error('同一批 K 棒的 adjusted 要一樣');
      const common = rows === 0 ? {} : { source: String(source), instrument: query.instrument, interval: query.interval, final: true, ...(adjusted ? { adjusted } : {}) };
      return encodeTable({ type: 'bar', v: 0, common, columns: COLUMNS.map(([name], c) => ({ name, type: 'f64', values: columns[c]!.subarray(0, rows) })) }).buffer as ArrayBuffer;
    },
  };
}

/**
 * 一段一段拿一列一列的陣列：每段另外查一次、從上一段最後一根的下一刻接（start 在主鍵裡，不會重複也不會漏；同一個交易裡看到的是同一份）。
 * 一次拿一段比 iterate() 一列一列拿快。
 */
function* rowArrays(statement: StatementSync, query: BarQuery, chunkRows: number, limit: number): Generator<readonly unknown[]> {
  let from = query.from;
  for (let left = limit; left > 0; left -= chunkRows) {
    const page = statement.all(query.instrument, query.interval, from, query.to, Math.min(chunkRows, left)) as unknown as unknown[][];
    yield* page;
    if (page.length < chunkRows) return;
    from = Number(page.at(-1)![0]) + 1;
  }
}

async function read(request: ReadRequest) {
  const cancel = new Int32Array(request.cancel);
  const { query } = request;
  const table = query.live ? 'bar_live' : 'bar';
  let outcome: ReaderResponse | undefined;
  let db: DatabaseSync | undefined;
  let inTransaction = false;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${Math.trunc(init.busyTimeoutMs)}`);
    db.exec('BEGIN');
    inTransaction = true;
    const encoder = request.encoded ? barTable(query) : undefined;
    const statement = db.prepare(`SELECT ${encoder ? selected(query.live) : '*'} FROM ${table} WHERE instrument = ? AND interval = ? AND start >= ? AND start < ? ORDER BY start LIMIT ?`);
    if (encoder) statement.setReturnArrays(true);
    let chunk: Bar[] = [];
    let inChunk = 0;
    let rows = 0;
    let chunks = 0;
    let truncated = false;
    let cancelled = false;
    const limit = request.maxRows + 1;
    const found = encoder ? rowArrays(statement, query, request.chunkRows, limit) : statement.iterate(query.instrument, query.interval, query.from, query.to, limit);
    for (const row of found) {
      if (rows === request.maxRows) { truncated = true; break; }
      if (encoder) encoder.add(row as readonly unknown[]);
      else chunk.push(rowToBar(row as Record<string, unknown>));
      rows++;
      inChunk++;
      if (inChunk === request.chunkRows) {
        // 一段一段送：主執行緒一次只收一段（一次收下整包會卡住主執行緒）。
        chunks++;
        if (!encoder) post({ type: 'read-chunk', id: request.id, bars: chunk });
        chunk = [];
        inChunk = 0;
        await waitGate();
        if (Atomics.load(cancel, 0) === 1) { cancelled = true; break; }
      }
    }
    if (inChunk && !cancelled) {
      chunks++;
      if (!encoder) post({ type: 'read-chunk', id: request.id, bars: chunk });
    }
    outcome = { type: 'read-result', id: request.id, truncated, cancelled, chunks, rows };
    if (encoder && !cancelled) outcome.bytes = encoder.encode();
  } catch (error) {
    outcome = { type: 'read-error', id: request.id, error: errorInfo(error) };
  } finally {
    if (inTransaction) { try { db?.exec('COMMIT'); } catch { /* 唯讀的交易 */ } }
    try { db?.close(); } catch { /* 已經關了 */ }
  }
  // 交易結束、連線放掉之後才回結果：等結果的人拿到時，WAL 已經回收得了。
  if (outcome.type === 'read-result' && outcome.bytes) port.postMessage(outcome, [outcome.bytes]);
  else post(outcome);
}

port.on('message', (message: ReadRequest) => {
  if (message.type === 'read') void read(message);
});
post({ type: 'ready' });
