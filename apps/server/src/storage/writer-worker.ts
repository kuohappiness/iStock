// 寫入的背景執行緒（docs/tasks/skeleton.md 3a 第 6 點）：開 market.sqlite 與 userdata.sqlite 的讀寫連線，主執行緒送來的訊息照順序一個一個做。
// - K 棒由主執行緒成批送來（💡 每 1 秒一批），一批在同一個交易裡寫，水位跟著寫。
// - 缺口（寫入的佇列滿了丟掉的那一段）比之後的 K 棒先送來，照順序先記進資料庫。
// - 「缺口補好了」跟著補上的 K 棒那一批送來，在同一個交易裡、K 棒之後寫：中間被強制結束時兩個都沒寫，重開之後還會再補。
// - 💡 每分鐘對兩個檔做一次被動的回收（wal_checkpoint(PASSIVE)）。
// - 備份用 SQLite 的備份功能，一邊備份一邊照樣寫（備份分很多步做，中間會讓出這個執行緒）。
// - 測試用的關卡（gate）：關著的時候停在下一個訊息之前，不處理任何訊息（測「缺口還沒記進資料庫就被強制結束」）。
import { parentPort, workerData } from 'node:worker_threads';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { initMarket, marketWriter, openGaps, readWatermarks } from './market-db.ts';
import { openUserdata, userdataStore } from './userdata-db.ts';
import type { WriterRequest, WriterResponse, WriterInit } from './protocol.ts';
import { errorInfo } from './protocol.ts';

const init = workerData as WriterInit;
const port = parentPort!;
const post = (message: WriterResponse) => port.postMessage(message);
const gate = init.gate ? new Int32Array(init.gate) : undefined;

async function waitGate() {
  if (!gate) return;
  while (Atomics.load(gate, 0) === 0) {
    Atomics.store(gate, 1, 1);
    const waiting = Atomics.waitAsync(gate, 0, 0, 1000);
    if (waiting.async) await waiting.value;
  }
  Atomics.store(gate, 1, 0);
}

let market: DatabaseSync;
let userdataDb: DatabaseSync;
try {
  market = new DatabaseSync(join(init.dir, 'market.sqlite'));
  market.exec(`PRAGMA busy_timeout = ${Math.trunc(init.busyTimeoutMs)}`);
  initMarket(market);
  ({ db: userdataDb } = await openUserdata(join(init.dir, 'userdata.sqlite'), { now: () => Date.now() * 1000, busyTimeoutMs: init.busyTimeoutMs }));
} catch (error) {
  post({ type: 'init-error', error: errorInfo(error) });
  process.exit(0);
}
const writer = marketWriter(market);
const userdata = userdataStore(userdataDb);

const checkpoint = setInterval(() => {
  try {
    market.exec('PRAGMA wal_checkpoint(PASSIVE)');
    userdataDb.exec('PRAGMA wal_checkpoint(PASSIVE)');
  } catch { /* 下一次再做 */ }
}, init.checkpointEveryMs);

const backups = new Set<Promise<unknown>>();

function handle(message: WriterRequest): unknown {
  switch (message.type) {
    case 'bars': writer.writeBars(message.rows, message.resolves, message.now); return message.rows.length;
    case 'gaps': writer.recordGaps(message.gaps, message.now); return message.gaps.length;
    case 'watermarks': return readWatermarks(market);
    case 'open-gaps': return openGaps(market);
    case 'checkpoint': {
      const db = message.which === 'market' ? market : userdataDb;
      const row = db.prepare(`PRAGMA wal_checkpoint(${message.mode})`).get() as { busy: number; log: number; checkpointed: number };
      return { busy: Number(row.busy), log: Number(row.log), checkpointed: Number(row.checkpointed) };
    }
    case 'journal-mode': {
      const db = message.which === 'market' ? market : userdataDb;
      return (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode;
    }
    case 'watchlist.get': return userdata.getWatchlist();
    case 'watchlist.apply': {
      userdata.pruneOps(message.now);
      const applied = userdata.apply(message.envelope, message.now);
      const change = applied.result.ok && !applied.repeated ? userdata.changeFor(applied.result) : undefined;
      return { applied, change };
    }
    case 'device.add': userdata.addDevice(message.device); return undefined;
    case 'device.list': return userdata.listDevices();
    case 'device.revoke': return userdata.revokeDevice(message.deviceId, message.at);
    case 'halt.load': return userdata.loadHalt(message.source);
    case 'halt.save': userdata.saveHalt(message.halt); return undefined;
    case 'halt.clear': userdata.clearHalt(message.source); return undefined;
    case 'ledger.load': return userdata.loadLedger(message.source);
    case 'ledger.save': userdata.saveLedger(message.ledger, message.now); return undefined;
    case 'backup': {
      // 不等備份做完就處理下一個訊息：一邊備份一邊照樣寫。
      const db = message.which === 'market' ? market : userdataDb;
      const id = message.id;
      const running = backup(db, message.dest).then(
        () => post({ type: 'result', id, ok: true, value: undefined }),
        (error: unknown) => post({ type: 'result', id, ok: false, error: errorInfo(error) }),
      );
      backups.add(running);
      void running.finally(() => backups.delete(running));
      return BACKUP_STARTED;
    }
    case 'close': return undefined;
  }
}

const BACKUP_STARTED = Symbol('backup');
const queue: WriterRequest[] = [];
let draining = false;

async function drain() {
  if (draining) return;
  draining = true;
  while (queue.length) {
    await waitGate();
    const message = queue.shift()!;
    if (message.type === 'close') {
      await Promise.allSettled([...backups]);
      clearInterval(checkpoint);
      try { market.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch { /* 關掉時 SQLite 自己會做 */ }
      market.close();
      userdataDb.close();
      post({ type: 'result', id: message.id, ok: true, value: undefined });
      port.close();
      return;
    }
    try {
      const value = handle(message);
      if (value !== BACKUP_STARTED) post({ type: 'result', id: message.id, ok: true, value });
    } catch (error) {
      post({ type: 'result', id: message.id, ok: false, error: errorInfo(error) });
    }
  }
  draining = false;
}

port.on('message', (message: WriterRequest) => {
  queue.push(message);
  void drain();
});
post({ type: 'ready' });
