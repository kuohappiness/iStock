// K 線歷史讀取的背景執行緒（docs/tasks/skeleton.md 3a 第 6 點）：每個請求另開一條唯讀的連線，在一個短的交易裡一段一段讀（iterate()）。
// - 一次最多 💡 50,000 列；多的不讀，回 truncated。
// - 每讀完一段（💡 1,000 列）就把那一段送回主執行緒，看一次取消的旗子：取消了就在下一段之前停下、結束交易、放掉連線（不然 WAL 回收不了）。
//   最後的結果在連線放掉之後才送。
// - 測試用的關卡（gate）：關著的時候讀完一段就停住（交易還開著），主執行緒照樣送報價。
import { parentPort, workerData } from 'node:worker_threads';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { rowToBar } from './market-db.ts';
import type { Bar } from '@istock/model';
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
    const statement = db.prepare(`SELECT * FROM ${table} WHERE instrument = ? AND interval = ? AND start >= ? AND start < ? ORDER BY start LIMIT ?`);
    let chunk: Bar[] = [];
    let rows = 0;
    let chunks = 0;
    let truncated = false;
    let cancelled = false;
    for (const row of statement.iterate(query.instrument, query.interval, query.from, query.to, request.maxRows + 1)) {
      if (rows === request.maxRows) { truncated = true; break; }
      chunk.push(rowToBar(row as Record<string, unknown>));
      rows++;
      if (chunk.length === request.chunkRows) {
        // 一段一段送：主執行緒一次只收一段（一次收下整包會卡住主執行緒）。
        chunks++;
        post({ type: 'read-chunk', id: request.id, bars: chunk });
        chunk = [];
        await waitGate();
        if (Atomics.load(cancel, 0) === 1) { cancelled = true; break; }
      }
    }
    if (chunk.length && !cancelled) {
      chunks++;
      post({ type: 'read-chunk', id: request.id, bars: chunk });
    }
    outcome = { type: 'read-result', id: request.id, truncated, cancelled, chunks };
  } catch (error) {
    outcome = { type: 'read-error', id: request.id, error: errorInfo(error) };
  } finally {
    if (inTransaction) { try { db?.exec('COMMIT'); } catch { /* 唯讀的交易 */ } }
    try { db?.close(); } catch { /* 已經關了 */ }
  }
  // 交易結束、連線放掉之後才回結果：等結果的人拿到時，WAL 已經回收得了。
  post(outcome);
}

port.on('message', (message: ReadRequest) => {
  if (message.type === 'read') void read(message);
});
post({ type: 'ready' });
