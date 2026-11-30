// K 線歷史讀取的背景執行緒（docs/tasks/skeleton.md 3a 第 6 點）：每個請求另開一條唯讀的連線，在一個短的交易裡一段一段讀（iterate()）。
// - 一次最多 💡 50,000 列；多的不讀，回 truncated。
// - 每讀完一段看一次取消的旗子：取消了就在下一段之前停下、結束交易、放掉連線（不然 WAL 回收不了）。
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
let openConnections = 0;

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
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec(`PRAGMA busy_timeout = ${Math.trunc(init.busyTimeoutMs)}`);
  openConnections++;
  let inTransaction = false;
  try {
    db.exec('BEGIN');
    inTransaction = true;
    const statement = db.prepare(`SELECT * FROM ${table} WHERE instrument = ? AND interval = ? AND start >= ? AND start < ? ORDER BY start LIMIT ?`);
    const bars: Bar[] = [];
    let chunks = 0;
    let cancelled = false;
    let inChunk = 0;
    for (const row of statement.iterate(query.instrument, query.interval, query.from, query.to, request.maxRows + 1)) {
      if (bars.length === request.maxRows) {
        post({ type: 'read-result', id: request.id, bars, truncated: true, cancelled: false, chunks: chunks + 1 });
        return;
      }
      bars.push(rowToBar(row as Record<string, unknown>));
      if (++inChunk === request.chunkRows) {
        inChunk = 0;
        chunks++;
        await waitGate();
        if (Atomics.load(cancel, 0) === 1) { cancelled = true; break; }
      }
    }
    if (inChunk) chunks++;
    post({ type: 'read-result', id: request.id, bars: cancelled ? [] : bars, truncated: false, cancelled, chunks });
  } catch (error) {
    post({ type: 'read-error', id: request.id, error: errorInfo(error) });
  } finally {
    if (inTransaction) { try { db.exec('COMMIT'); } catch { /* 唯讀的交易 */ } }
    db.close();
    openConnections--;
    post({ type: 'released', id: request.id, openConnections });
  }
}

port.on('message', (message: ReadRequest) => {
  if (message.type === 'read') void read(message);
});
post({ type: 'ready' });
