// 寫入的背景執行緒（docs/tasks/skeleton.md 3a 第 6 點）：開 market.sqlite 與 userdata.sqlite 的讀寫連線，主執行緒送來的訊息照順序一個一個做。
// - K 棒由主執行緒成批送來（💡 每 1 秒一批），一批在同一個交易裡寫，水位跟著寫。
// - 缺口（寫入的佇列滿了丟掉的那一段）比之後的 K 棒先送來，照順序先記進資料庫。
// - 「缺口補好了」跟著補上的 K 棒那一批送來，在同一個交易裡、K 棒之後寫：中間被強制結束時兩個都沒寫，重開之後還會再補。
// - 💡 每分鐘對兩個檔做一次被動的回收（wal_checkpoint(PASSIVE)）。
// - 備份不在這裡做：另一個背景執行緒用自己的唯讀連線做（backup-worker.ts），這裡照樣寫。
// - 測試用的關卡（gate）：關著（0）的時候停在下一個訊息之前，不處理任何訊息（測「缺口還沒記進資料庫就被強制結束」）；
//   1 是開著；-n 是再放 n 個訊息過去就關上（測「哪一個先寫」）。
import '../markets.ts';
import { parentPort, workerData } from 'node:worker_threads';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dailyClosesOn, importCorporateActions, importDailyBars, importHistoryBars, initMarket, getMarketMeta, loadCorporateActions, loadInstrumentCache, loadSnapshotCache, marketWriter, minuteCoverage, openGaps, pruneMinuteBars, reassignDays, readWatermarks, saveCorporateActions, saveInstrumentCache, saveSnapshotCache, setMarketMeta } from './market-db.ts';
import { indexDays, pendingDetails, pendingRights, saveIndexDays, saveShares, shareSummary } from './shares-db.ts';
import { exportNotices, importNotices, noticeDigest, noticeSummary, saveNotices } from './notices-db.ts';
import { openUserdata, userdataStore } from './userdata-db.ts';
import { drawingStore } from './drawings-db.ts';
import type { WriterRequest, WriterResponse, WriterInit } from './protocol.ts';
import { errorInfo } from './protocol.ts';

const init = workerData as WriterInit;
const port = parentPort!;
const post = (message: WriterResponse) => port.postMessage(message);
const gate = init.gate ? new Int32Array(init.gate) : undefined;

async function waitGate() {
  if (!gate) return;
  for (;;) {
    const value = Atomics.load(gate, 0);
    if (value < 0) { Atomics.store(gate, 0, value + 1); break; }
    if (value !== 0) break;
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
const drawings = drawingStore(userdataDb);

const checkpoint = setInterval(() => {
  try {
    market.exec('PRAGMA wal_checkpoint(PASSIVE)');
    userdataDb.exec('PRAGMA wal_checkpoint(PASSIVE)');
  } catch { /* 下一次再做 */ }
}, init.checkpointEveryMs);

function handle(message: WriterRequest): unknown {
  switch (message.type) {
    case 'bars': writer.writeBars(message.rows, message.resolves, message.now); return message.rows.length;
    case 'gaps': writer.recordGaps(message.gaps, message.now); return message.gaps.length;
    case 'watermarks': return readWatermarks(market);
    case 'open-gaps': return openGaps(market);
    case 'instruments.save': saveInstrumentCache(market, message.tradingDay, message.value, message.now, message.market); return undefined;
    case 'instruments.load': return loadInstrumentCache(market, message.tradingDay, message.market);
    case 'snapshots.save': saveSnapshotCache(market, message.tradingDay, message.value, message.now, message.market); return undefined;
    case 'snapshots.load': return loadSnapshotCache(market, message.tradingDay, message.market);
    case 'actions.save': return saveCorporateActions(market, message.actions);
    case 'actions.load': return loadCorporateActions(market, message.instrument);
    case 'daily.closes-on': return dailyClosesOn(market, message.day, message.start);
    case 'history.bars': return importDailyBars(market, message.bars);
    case 'history.minute': return importHistoryBars(market, message.bars, '1m', { replaceCore: message.replaceCore });
    case 'market.meta.get': return getMarketMeta(market, message.key);
    case 'minute.prune': return pruneMinuteBars(market, message.before);
    case 'days.reassign': return reassignDays(market, message.instruments, message.spans);
    case 'market.meta.set': setMarketMeta(market, message.key, message.value); return undefined;
    case 'minute.coverage': return minuteCoverage(market, message.instrument, message.from, message.to);
    case 'history.actions': return importCorporateActions(market, message.actions);
    case 'notices.save': return saveNotices(market, message.venue, message.notices, message.days, message.now);
    case 'notices.summary': return noticeSummary(market);
    case 'notices.digest': return noticeDigest(market);
    case 'notices.export': return exportNotices(market, message.path);
    case 'notices.import': return importNotices(market, message.path);
    case 'shares.save': return saveShares(market, message.source, message.venue, message.rows, message.range, message.now, message.sure);
    case 'shares.pending': return pendingDetails(market, message.source, message.before);
    case 'shares.pendingRights': return pendingRights(market, message.source);
    case 'shares.summary': return shareSummary(market);
    case 'index.save': return saveIndexDays(market, message.index, message.days, message.now);
    case 'index.read': return indexDays(market, message.index, message.from);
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
    case 'device.revoke-all': return userdata.revokeAllDevices(message.at);
    case 'device.touch': userdata.touchDevice(message.deviceId, message.at); return undefined;
    case 'setting.get': return userdata.getSetting(message.key);
    case 'setting.set': userdata.setSetting(message.key, message.value, message.now); return undefined;
    case 'usersettings.get': return userdata.userSettings();
    case 'usersettings.put': return userdata.putUserSetting(message.key, message.value, message.now);
    case 'drawings.list': return drawings.list();
    case 'drawings.deleted': return drawings.deleted(message.now);
    case 'drawings.apply': userdata.pruneOps(message.now); return drawings.apply(message.envelope, message.now);
    case 'drawings.purge': return drawings.purge(message.now);
    case 'closed.list': return userdata.closedDays();
    case 'closed.mark': userdata.markClosed(message.days); return undefined;
    case 'closed.unmark': return userdata.unmarkClosed(message.venues, message.tradingDay);
    case 'push.list': return userdata.pushSubscriptions(message.deviceId);
    case 'push.save': return userdata.savePushSubscription(message.subscription);
    case 'push.delete': return userdata.deletePushSubscription(message.endpoint);
    case 'halt.load': return userdata.loadHalt(message.source);
    case 'halt.save': userdata.saveHalt(message.halt); return undefined;
    case 'halt.clear': userdata.clearHalt(message.source); return undefined;
    case 'ledger.load': return userdata.loadLedger(message.source);
    case 'ledger.save': userdata.saveLedger(message.ledger, message.now); return undefined;
    case 'alerts.load': return userdata.loadAlerts();
    case 'alerts.op': return userdata.alertOp(message.opId);
    case 'alerts.commit': userdata.pruneOps(message.now); userdata.commitAlert(message.commit, message.now); return undefined;
    case 'alerts.state': userdata.saveAlertState(message.alert); return undefined;
    case 'alerts.event': return userdata.recordAlertEvent(message.event, message.alert, message.now);
    case 'alerts.event-push': userdata.setAlertEventPush(message.eventId, message.push); return undefined;
    case 'alerts.events': return userdata.alertEvents(message.since, message.limit);
    case 'alerts.pending': return userdata.pendingAlertEvents();
    case 'close': return undefined;
  }
}

const queue: WriterRequest[] = [];
let draining = false;

async function drain() {
  if (draining) return;
  draining = true;
  while (queue.length) {
    await waitGate();
    const message = queue.shift()!;
    if (message.type === 'close') {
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
      post({ type: 'result', id: message.id, ok: true, value });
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
