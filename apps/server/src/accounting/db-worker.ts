// 帳務資料庫的背景執行緒：打開、寫入、重算都在這裡，不卡住行情推播（重算十年的帳要 2～3 秒）。收集的時候才開，查完就關（db.ts）。
// 收到的是券商回應的原文：在這裡用 parseExact 讀（數字照原文的寫法存）、換掉帳號再存。錯誤只回代碼，不回訊息（訊息可能帶內容）。
import { existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { AccountingFormatError, clearImportLeftovers, comparePrices, exportCsv, exportDatabase, firstFetch, importDatabase, ImportError, inTransaction, needsLots, openAccounting, parseExact, readProgress, rebuild, recordFetch, recordSymbol } from '@istock/accounting';
import type { Json } from '@istock/accounting';
import type { DbCalls, DbInit, DbRequest, DbResponse, StoredFetch } from './db.ts';

const port = parentPort!;
const { path } = workerData as DbInit;
/** 匯入以前留一份（只留最近一份）：匯進來的混在一起就分不開，匯錯了還換得回來。空的不用。 */
const backups = join(dirname(path), 'backups');
const BEFORE_IMPORT = /^\.?before-import-\d+\.sqlite/;
const kept = () => (existsSync(backups) ? readdirSync(backups).filter((name) => BEFORE_IMPORT.test(name)) : []);
const discard = (names: string[]) => { for (const name of names) try { unlinkSync(join(backups, name)); } catch { /* 下次匯入再刪 */ } };
// 上次匯入到一半留下的暫存：打開以前就清，磁碟滿了打不開時也清得掉。
clearImportLeftovers(dirname(path));
discard(kept().filter((name) => name.startsWith('.')));

const { db } = await openAccounting(path, { now: Date.now });
// 上次可能死在「存了原始層、還沒重算」的中間：先重算，之後看到的進度才對。
let rebuilt = rebuild(db);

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

const calls: { [K in keyof DbCalls]: (args: DbCalls[K]['args']) => DbCalls[K]['result'] | Promise<DbCalls[K]['result']> } = {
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
  needsLots: ({ source, account, text }) => needsLots(db, source, account, JSON.parse(text) as Record<string, unknown>[], rebuilt),
  rebuild() { rebuilt = rebuild(db); },
  progress: () => ({ accounts: readProgress(db, rebuilt), first: firstFetch(db) }),
  prices: () => comparePrices(db),
  export({ dir, csv }) {
    exportDatabase(db, join(dir, 'accounting.sqlite'));
    return ['accounting.sqlite', ...(csv ? exportCsv(db, dir) : [])];
  },
  async import({ path: file, sure }) {
    const old = kept();
    const count = () => db.prepare('SELECT COUNT(*) AS n FROM fetch').get()!.n;
    const before = count();
    let writing = false;
    try {
      const done = await importDatabase(db, file, { workDir: dirname(path), now: Date.now, sure, beforeWrite() {
        if (firstFetch(db) !== undefined) { mkdirSync(backups, { recursive: true }); exportDatabase(db, join(backups, `before-import-${Date.now()}.sqlite`)); }
        writing = true;
      } });
      // 成功了才換掉上一份；什麼都沒加的，上一份照留。
      if (writing) { discard(old); rebuilt = {}; }
      return { done };
    } catch (error) {
      // 查詢沒有變多，就是整份退回去了：剛留的那一份是多的。變多了的（不該發生）兩份都留。
      const untouched = !db.isTransaction && count() === before;
      if (untouched) discard(kept().filter((name) => !old.includes(name)));
      if (error instanceof ImportError && error.code === 'unrelated') return { ask: error.accounts };
      if (untouched && !(error instanceof ImportError || error instanceof AccountingFormatError)) {
        const code = writing ? 'unsaved' : 'unreadable';
        throw Object.assign(new Error(code), { code });
      }
      throw error;
    }
  },
  close() { db.close(); },
};

port.on('message', async ({ id, name, args }: DbRequest) => {
  let reply: DbResponse;
  try {
    reply = { id, ok: true, result: await calls[name](args as never) };
  } catch (error) {
    const e = error as { name?: unknown; code?: unknown } | undefined;
    reply = { id, ok: false, code: String(typeof e?.code === 'string' ? e.code : e?.name ?? 'Error').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) };
  }
  port.postMessage(reply);
  if (name === 'close') port.close();
});
port.postMessage({ id: 0, ok: true } satisfies DbResponse);
