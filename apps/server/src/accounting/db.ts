// 帳務資料庫的背景執行緒（db-worker.ts）怎麼叫。它出錯、死掉都只讓這次收集失敗，不影響看盤。
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { writeEdit, AccountProgress, Bytes, CurrentHoldings, FetchInput, Identity, Imported, OpenedAccounting, Recorded, Summary, SymbolFact, TradingFacts, Unrelated, UserEdit } from '@istock/accounting';

/** 加密的檔要給它的鑰匙（file-key.ts），沒有就是一般的檔。 */
export interface DbInit { path: string; key?: Bytes | undefined }
/** 退回上一版時換下來的（.replaced）、壞掉收起來而現在讀得到的（.damaged）裡，現在的資料庫沒有的：幾次查詢、哪幾天，和使用者自己寫的幾筆。why：讀不了的原因（tooNew 是要更新之後才讀得了）。 */
export interface Aside { file: string; fetches: number; days: string[]; marks: number; why?: string }
/** 匯入之後和來源比：來源有幾筆（查詢、代號、使用者自己寫的）現在還找不到；兩份的內容是不是完全一樣；現在這一份的個數與日子。 */
export interface Checked { missing: number; same: boolean; summary: Summary }
/** 交易分析要的帳務（@istock/accounting 的 TradingFacts）：整份寫成 JSON 的位元組，交給算的那個執行緒，不在主執行緒拆開；畫面還沒算好就要的另外拿出來。裡面的 accounts 沒有查成的時間（at）：內容一樣就不用重算。 */
export interface Books extends Pick<TradingFacts, 'accounts' | 'feePlans'> { bytes: ArrayBuffer }
/** 一次查詢：條件，和券商回應的原文（查失敗的沒有）。one：回應是一個物件，不是清單。 */
export type StoredFetch = Omit<FetchInput, 'rows' | 'parent'> & { text?: string; one?: boolean };
export interface DbCalls {
  /** 一份清單和它的明細。 */
  save: { args: { list: StoredFetch; lots: { seq: number; fetch: StoredFetch }[]; identities: Identity[]; /** 清單那一次的編號；平常不用給。 */ id?: string | undefined }; result: { stored: Recorded['stored'] } };
  symbols: { args: { facts: SymbolFact[] }; result: void };
  /** 找不到市場的那幾檔，照下市清單（past.ts）與現在的商品清單補；有補就重算、存好。 */
  past: { args: { past: SymbolFact[]; listed: SymbolFact[] }; result: void };
  /** 剛查到的已實現清單，第幾筆要查明細。 */
  needsLots: { args: { source: string; account: string; text: string }; result: number[] };
  rebuild: { args: undefined; result: void };
  /** first：最早那一次查詢的編號（空的資料庫沒有）。 */
  progress: { args: undefined; result: { accounts: AccountProgress[]; first: string | undefined; /** comparePrices 的結果。 */ prices: { same: number; near: number; other: number } } };
  /** 每個帳戶現在的庫存（證券帳戶的）。 */
  holdings: { args: undefined; result: CurrentHoldings };
  books: { args: { accounts: string[] }; result: Books };
  /** 存一次使用者自己寫的（長期持有的標記、實收的股利、手續費折扣）；存到硬碟了才回。 */
  edit: { args: { edit: UserEdit; accounts: string[]; at: number }; result: ReturnType<typeof writeEdit> };
  prices: { args: undefined; result: { same: number; near: number; other: number } };
  /** 匯出到剛建好的空資料夾：完整的副本，csv 時再加每個檢視表一個 CSV。回寫了哪幾個檔。 */
  export: { args: { dir: string; csv: boolean }; result: string[] };
  /** 合併另一份進來。ask：這幾個代稱不知道是不是同一個帳戶，什麼都還沒動；使用者說是的寫在 sure 再叫一次。 */
  import: { args: { path: string; sure: string[]; /** 是這台自己換下來、收起來的，用同一把鑰匙。 */ own?: boolean; /** 那個檔是用這把加密的（別台傳來的）。 */ key?: Bytes | undefined }; result: { done: Imported } | { ask: Unrelated[] } };
  /** 從硬碟重新讀這一份，和加密的檔比。 */
  check: { args: { path: string; key: Bytes }; result: Checked };
  /** 另外做一份給別台：用 key 加密。 */
  seal: { args: { path: string; key: Bytes }; result: void };
  aside: { args: undefined; result: Aside[] };
  close: { args: undefined; result: void };
}
export interface DbRequest { id: number; name: keyof DbCalls; args: unknown }
export type DbResponse = { id: number; ok: true; result?: unknown } | { id: number; ok: false; code: string };

/** code 是我們列得出來的代碼（SQLite 的錯誤碼、錯誤的種類），不帶內容。 */
export class AccountingDbError extends Error {
  readonly code: string;
  constructor(code: string) { super(`帳務資料庫：${code}`); this.name = 'AccountingDbError'; this.code = code; }
}

export interface AccountingDb {
  /** 檔不見或壞了，這次打開改用前一晚留的那一份。 */
  recovered: OpenedAccounting['recovered'];
  call<K extends keyof DbCalls>(name: K, args: DbCalls[K]['args']): Promise<DbCalls[K]['result']>;
  close(): Promise<void>;
}

/** 關不掉時最多等多久就直接結束那個執行緒（原始層一筆一筆寫完才算，中斷了不會有半套）。 */
const CLOSE_MS = 5_000;

export async function openAccountingDb(path: string, preparePrivateDir: (dir: string) => void, key?: Bytes): Promise<AccountingDb> {
  // 權限只在資料夾剛建好時設：Windows 上每次都設會跑一個同步的程序，卡住推播。
  const dir = dirname(path);
  if (!existsSync(dir)) { mkdirSync(dir, { recursive: true }); preparePrivateDir(dir); }
  const worker = new Worker(new URL('./db-worker.ts', import.meta.url), { workerData: { path, key } satisfies DbInit });
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let dead: AccountingDbError | undefined;
  const fail = (error: AccountingDbError) => { dead ??= error; for (const w of waiting.values()) w.reject(dead); waiting.clear(); };
  const exited = new Promise<void>((resolve) => { worker.once('exit', () => { fail(new AccountingDbError('exited')); resolve(); }); });
  worker.on('error', (error: Error & { code?: unknown }) => fail(new AccountingDbError(typeof error.code === 'string' ? error.code.slice(0, 40) : error.name)));
  worker.on('message', (reply: DbResponse) => {
    const w = waiting.get(reply.id);
    waiting.delete(reply.id);
    if (reply.ok) w?.resolve(reply.result); else w?.reject(new AccountingDbError(reply.code));
  });
  const ask = (id: number, send?: DbRequest) => new Promise<unknown>((resolve, reject) => {
    if (dead) { reject(dead); return; }
    waiting.set(id, { resolve, reject });
    if (send) worker.postMessage(send);
  });
  let last = 0;
  const recovered = await ask(0) as AccountingDb['recovered'];
  return {
    recovered,
    call: (name, args) => { const id = ++last; return ask(id, { id, name, args }) as Promise<never>; },
    async close() {
      if (dead) return;
      const timer = setTimeout(() => { void worker.terminate(); }, CLOSE_MS);
      await ask(++last, { id: last, name: 'close', args: undefined }).catch(() => {});
      await exited;
      clearTimeout(timer);
    },
  };
}
