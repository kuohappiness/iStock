// 帳務資料庫的背景執行緒：打開、寫入、重算都在這裡，不卡住行情推播（重算十年的帳要 2～3 秒）。收集的時候才開，查完就關（db.ts）。
// 給了鑰匙的（加密的檔）整個放在記憶體：這裡是唯一打開它的地方，每一次寫完都存到硬碟，存好了才回「好了」。
// 收到的是券商回應的原文：在這裡用 parseExact 讀（數字照原文的寫法存）、換掉帳號再存。錯誤只回代碼，不回訊息（訊息可能帶內容）。
import { existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { AccountingFormatError, clearImportLeftovers, comparePrices, countWritten, exportCsv, exportDatabase, exportSealed, firstFetch, importDatabase, ImportError, inTransaction, lacking, needsLots, openAccounting, openCopy, openUpgraded, parseExact, readHoldings, readProgress, readTradingFacts, rebuild, recordFetch, recordPast, recordSymbol, SealError, summarize, writeEdit } from '@istock/accounting';
import type { Json } from '@istock/accounting';
import type { Aside, Books, DbCalls, DbInit, DbRequest, DbResponse, StoredFetch } from './db.ts';
import { SEALED_MAX } from './files.ts';

const port = parentPort!;
const { path, key } = workerData as DbInit;
/** 匯入以前留一份（只留最近一份）：匯進來的混在一起就分不開，匯錯了還換得回來。空的不用。 */
const backups = join(dirname(path), 'backups');
const BEFORE_IMPORT = /^\.?before-import-\d+\.sqlite/;
/** 退回上一版時換下來的，與壞掉收起來的。 */
const ASIDE = /^accounting\.sqlite\.(replaced|damaged)(\.\d+)?$/;
const kept = () => (existsSync(backups) ? readdirSync(backups).filter((name) => BEFORE_IMPORT.test(name)) : []);
const discard = (names: string[]) => { for (const name of names) try { unlinkSync(join(backups, name)); } catch { /* 下次匯入再刪 */ } };
// 上次匯入到一半留下的暫存：打開以前就清，磁碟滿了打不開時也清得掉。
clearImportLeftovers(dirname(path));
discard(kept().filter((name) => name.startsWith('.')));

const { db, save: flush, recovered } = await openAccounting(path, { now: Date.now, key });
/** 存到硬碟失敗過：記憶體裡多了硬碟上沒有的，這一份不能再用，之後一律回當時的錯誤，下次重新打開。 */
let broken: string | undefined;
const saved = <T>(value: T): T => { try { flush(); } catch (error) { broken = codeOf(error); throw error; } return value; };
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
  save: ({ list, lots, identities, id }) => saved(inTransaction(db, () => {
    const first = store(list, identities, undefined, id);
    if (first.stored !== 'rows' && first.stored !== 'same') return { stored: first.stored };
    // 一份明細換不乾淨，不影響別份：那一筆標成沒查到。
    let rejected = false;
    for (const { seq, fetch } of lots) if (store(fetch, identities, { fetch: first.id, seq }).stored === 'rejected') rejected = true;
    return { stored: rejected ? 'rejected' : first.stored };
  })),
  // 不馬上存到硬碟：後面一定還有一次（存下一份清單或重算），斷電少掉的下次會再記。
  symbols({ facts }) { for (const fact of facts) recordSymbol(db, fact); },
  past({ past, listed }) { if (recordPast(db, past, listed)) { rebuilt = rebuild(db); saved(undefined); } },
  needsLots: ({ source, account, text }) => needsLots(db, source, account, JSON.parse(text) as Record<string, unknown>[], rebuilt),
  rebuild() { rebuilt = rebuild(db); saved(undefined); },
  progress: () => ({ accounts: readProgress(db, rebuilt), first: firstFetch(db), prices: comparePrices(db) }),
  holdings: () => readHoldings(db),
  books({ accounts: mine }) {
    const facts = readTradingFacts(db, mine);
    const { accounts, feePlans } = facts;
    // 查成的時間不放進去：只有它變的話，不用重算一次。
    const same = { ...facts, accounts: accounts.map((a) => ({ ...a, at: null })) };
    return { accounts, feePlans, bytes: new TextEncoder().encode(JSON.stringify(same)).buffer as ArrayBuffer };
  },
  edit({ edit, accounts, at }) { const done = writeEdit(db, edit, accounts, { at }); return done === 'ok' ? saved(done) : done; },
  prices: () => comparePrices(db),
  export({ dir, csv }) {
    exportDatabase(db, join(dir, 'accounting.sqlite'));
    return ['accounting.sqlite', ...(csv ? exportCsv(db, dir) : [])];
  },
  async import({ path: file, sure, own, key: theirs = own ? key : undefined }) {
    const old = kept();
    const count = () => Number(db.prepare('SELECT (SELECT COUNT(*) FROM fetch) + (SELECT COUNT(*) FROM symbol_fact) AS n').get()!.n) + countWritten(db);
    const before = count();
    let writing = false;
    try {
      const done = await importDatabase(db, file, { ...(key ? {} : { workDir: dirname(path) }), now: Date.now, sure, ...(theirs ? { key: theirs, ...(own ? {} : { maxBytes: SEALED_MAX }) } : {}), beforeWrite() {
        if (firstFetch(db) !== undefined || countWritten(db)) {
          mkdirSync(backups, { recursive: true });
          const to = join(backups, `before-import-${Date.now()}.sqlite`);
          if (key) exportSealed(db, to, key); else exportDatabase(db, to);
        }
        writing = true;
      } });
      // 成功了才換掉上一份；什麼都沒加的，上一份照留。
      if (writing) {
        // 加密的檔沒存成：硬碟上的還是匯入以前那一份。
        try { saved(undefined); } catch { discard(kept().filter((name) => !old.includes(name))); throw Object.assign(new Error('unsaved'), { code: 'unsaved' }); }
        // 原本留的「前一晚的」是匯入以前的（第一次搬進來時是空的）：再存一次，換成匯入以後的。做不成的話，剛才存好的那一份還在。
        try { flush(true); } catch { /* 下次打開再留 */ }
        discard(old);
        rebuilt = {};
      }
      return { done };
    } catch (error) {
      // 筆數沒有變多，就是整份退回去了：剛留的那一份是多的。變多了的（不該發生）兩份都留。
      const untouched = !db.isTransaction && count() === before;
      if (untouched) discard(kept().filter((name) => !old.includes(name)));
      if (error instanceof ImportError && error.code === 'unrelated') return { ask: error.accounts };
      // 是送來的那個檔不行，不是這台的。
      if (untouched && error instanceof SealError) throw Object.assign(new Error('file'), { code: `file_${error.code}` });
      if (untouched && !(error instanceof ImportError || error instanceof AccountingFormatError)) {
        const code = writing ? 'unsaved' : 'unreadable';
        throw Object.assign(new Error(code), { code });
      }
      throw error;
    }
  },
  check({ path: file, key: theirs }) {
    const source = openCopy(file, { key: theirs, maxBytes: SEALED_MAX });
    try {
      const now = openCopy(path, key ? { key } : {});
      try {
        const summary = summarize(now);
        const less = lacking(now, source);
        return { missing: less.fetches.length + less.symbols + less.marks, same: summarize(source).digest === summary.digest, summary };
      } finally { now.close(); }
    } finally { source.close(); }
  },
  seal({ path: to, key: theirs }) { exportSealed(db, to, theirs); },
  aside: () => (existsSync(dirname(path)) ? readdirSync(dirname(path)) : []).filter((name) => ASIDE.test(name)).sort().map((file): Aside => {
    let other;
    try {
      // 可能是比較舊的格式：在記憶體裡升級了再比，那個檔不動。
      other = openUpgraded(join(dirname(path), file), key ? { key } : {});
      const day = other.prepare('SELECT trading_day AS day, fetched_at AS at FROM fetch WHERE id = ?');
      const more = lacking(db, other);
      const days = more.fetches.map((id) => day.get(id)!).map((f) => String(f.day ?? new Date(Number(f.at) / 1000 + 8 * 3_600_000).toISOString().slice(0, 10)));
      return { file, fetches: more.fetches.length, days: [...new Set(days)].sort(), marks: more.marks };
    } catch (error) { return { file, fetches: 0, days: [], marks: 0, why: codeOf(error) }; } finally { other?.close(); }
    // 壞掉收起來的本來就多半讀不了，不用說；讀得到的（當時只是硬碟一時讀不到）才列。
  }).filter((a) => !(a.why && a.file.includes('.damaged'))),
  close() { db.close(); },
};

const codeOf = (error: unknown): string => {
  const e = error as { name?: unknown; code?: unknown } | undefined;
  return String(typeof e?.code === 'string' ? e.code : e?.name ?? 'Error').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40);
};
port.on('message', async ({ id, name, args }: DbRequest) => {
  let reply: DbResponse;
  try {
    if (broken !== undefined && name !== 'close') throw Object.assign(new Error(broken), { code: broken });
    reply = { id, ok: true, result: await calls[name](args as never) };
  } catch (error) { reply = { id, ok: false, code: codeOf(error) }; }
  // 位元組直接交過去，不多抄一份。
  port.postMessage(reply, name === 'books' && reply.ok ? [(reply.result as Books).bytes] : []);
  if (name === 'close') port.close();
});
port.postMessage({ id: 0, ok: true, result: recovered } satisfies DbResponse);
