// 帳務資料庫的背景執行緒：打開、寫入、重算都在這裡，不卡住行情推播（重算十年的帳要 2～3 秒）。收集的時候才開，查完就關（db.ts）。
// 收到的是券商回應的原文：在這裡用 parseExact 讀（數字照原文的寫法存）、換掉帳號再存。錯誤只回代碼，不回訊息（訊息可能帶內容）。
import { parentPort, workerData } from 'node:worker_threads';
import { comparePrices, firstFetch, inTransaction, needsLots, openAccounting, parseExact, readProgress, rebuild, recordFetch, recordSymbol } from '@istock/accounting';
import type { Json } from '@istock/accounting';
import type { DbCalls, DbInit, DbRequest, DbResponse, StoredFetch } from './db.ts';

const port = parentPort!;
const { path } = workerData as DbInit;
const { db } = await openAccounting(path, { now: Date.now });
// 上次可能死在「存了原始層、還沒重算」的中間：先重算，之後看到的進度才對。
rebuild(db);

const rowsOf = (text: string, one?: boolean): Json[] => {
  const value = parseExact(text);
  if (one) return [value];
  if (!Array.isArray(value)) throw new TypeError('shape');
  return value as Json[];
};
const store = (fetch: StoredFetch, identities: DbCalls['save']['args']['identities'], parent?: { fetch: string; seq: number }, id?: string) => {
  const { text, one, ...input } = fetch;
  return recordFetch(db, { ...input, ...(parent ? { parent } : {}), ...(text === undefined ? {} : { rows: rowsOf(text, one) }) }, identities, id === undefined ? undefined : () => id);
};

const calls: { [K in keyof DbCalls]: (args: DbCalls[K]['args']) => DbCalls[K]['result'] } = {
  // 清單和它的明細一起存：途中斷電，就整份都沒有。
  save: ({ list, lots, identities, id }) => inTransaction(db, () => {
    const saved = store(list, identities, undefined, id);
    if (saved.stored !== 'rows' && saved.stored !== 'same') return { stored: saved.stored };
    // 一份明細換不乾淨，不影響別份：那一筆標成沒查到。
    let rejected = false;
    for (const { seq, fetch } of lots) if (store(fetch, identities, { fetch: saved.id, seq }).stored === 'rejected') rejected = true;
    return { stored: rejected ? 'rejected' : saved.stored };
  }),
  symbols({ facts }) { for (const fact of facts) recordSymbol(db, fact); },
  needsLots: ({ source, account, text }) => needsLots(db, source, account, JSON.parse(text) as Record<string, unknown>[]),
  rebuild() { rebuild(db); },
  progress: () => ({ accounts: readProgress(db), first: firstFetch(db) }),
  prices: () => comparePrices(db),
  close() { db.close(); },
};

port.on('message', ({ id, name, args }: DbRequest) => {
  let reply: DbResponse;
  try {
    reply = { id, ok: true, result: calls[name](args as never) };
  } catch (error) {
    const e = error as { name?: unknown; code?: unknown } | undefined;
    reply = { id, ok: false, code: String(typeof e?.code === 'string' ? e.code : e?.name ?? 'Error').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) };
  }
  port.postMessage(reply);
  if (name === 'close') port.close();
});
port.postMessage({ id: 0, ok: true } satisfies DbResponse);
