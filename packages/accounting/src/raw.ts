// 原始層：券商回什麼就原樣存什麼，只增不改（規格 3.2）。這裡不看內容對不對、合不合理，那是整理層（derive.ts）的事。
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { redactRows, reveals } from './redact.ts';
import type { Identity, Json } from './redact.ts';
import { inTransaction, MAX_DECIMALS } from './schema.ts';

/** 哪一種查詢。lots 是明細：庫存的每一批、一筆平倉配到的每一批。 */
export const QUERIES = ['positions', 'position_lots', 'realized', 'realized_lots', 'balance', 'settlements', 'margin', 'dividends'] as const;
export type Query = (typeof QUERIES)[number];
/** 明細的上一層是哪一種清單。 */
export const PARENT_OF: Partial<Record<Query, Query>> = { position_lots: 'positions', realized_lots: 'realized' };
export type AccountType = 'securities' | 'futures' | 'foreign';
/** 為什麼查：daily 收盤後每天的；late 隔天早上才補的；backfill 往回補；manual 使用者按更新（不當成那一天的庫存）。 */
export type Purpose = 'daily' | 'late' | 'backfill' | 'manual';

export interface FetchInput {
  source: string;
  query: Query;
  /** 帳戶的代稱。 */
  account: string;
  accountType: AccountType;
  purpose: Purpose;
  /** 查到的算哪一個交易日收盤後的：只有當天的那幾種（庫存、餘額、交割款、保證金）要給，過了補不回來；manual 不給，其他的不用。 */
  tradingDay?: string | undefined;
  /** 查的期間（含頭尾），已實現要給。 */
  from?: string | undefined;
  to?: string | undefined;
  /** 數量的單位；證券的庫存、已實現與兩種明細一定要是 Share（不寫是張，零股會不見）。 */
  unit?: string | undefined;
  /** 明細屬於哪一次清單查詢的第幾筆（從 0 算）。清單那次寫著「和哪一次相同」時，照樣給清單那次自己的編號。 */
  parent?: { fetch: string; seq: number } | undefined;
  /** epoch 微秒。 */
  fetchedAt: number;
  /** 券商程式的版本。 */
  clientVersion: string;
  /** 沒查到的原因：只能是英數字的代碼，不能是回應的原文。有給就是失敗，不能同時給 rows。 */
  error?: string | undefined;
  rows?: readonly Json[] | undefined;
}

export interface Recorded {
  id: string;
  /** rows 存了每一筆；same 和上一次一樣，沒有重複存；failed 查詢失敗；rejected 換不乾淨帳號，一筆都沒存。 */
  stored: 'rows' | 'same' | 'failed' | 'rejected';
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const isDay = (value: unknown): value is string => typeof value === 'string' && DAY.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
const CODE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DATED: readonly Query[] = ['positions', 'balance', 'settlements', 'margin'];
const NEEDS_SHARE: readonly Query[] = ['positions', 'position_lots', 'realized', 'realized_lots'];

export const hashRows = (rows: readonly string[]): string => createHash('sha256').update(rows.join('\n')).digest('hex');

function checkInput(input: FetchInput): void {
  const wrong = (what: string): never => { throw new TypeError(`存帳務的參數不對：${what}`); };
  if (!CODE.test(input.source)) wrong('source');
  if (!QUERIES.includes(input.query)) wrong('query');
  // 代稱裡有一長串數字，多半是把真的帳號當成代稱了。
  if (!CODE.test(input.account) || /\d{5}/.test(input.account)) wrong('account');
  if (!['securities', 'futures', 'foreign'].includes(input.accountType)) wrong('accountType');
  if (!['daily', 'late', 'backfill', 'manual'].includes(input.purpose)) wrong('purpose');
  if (!CODE.test(input.clientVersion)) wrong('clientVersion');
  if (!Number.isSafeInteger(input.fetchedAt) || input.fetchedAt <= 0) wrong('fetchedAt');
  if (input.tradingDay !== undefined && !isDay(input.tradingDay)) wrong('tradingDay');
  if (DATED.includes(input.query) && (input.tradingDay === undefined) !== (input.purpose === 'manual')) wrong('tradingDay');
  if ((input.from === undefined) !== (input.to === undefined)) wrong('from、to');
  if (input.from !== undefined && !(isDay(input.from) && isDay(input.to) && input.from <= input.to!)) wrong('from、to');
  if (input.query === 'realized' && input.from === undefined) wrong('from、to');
  if (input.unit !== undefined && !CODE.test(input.unit)) wrong('unit');
  if (input.accountType === 'securities' && NEEDS_SHARE.includes(input.query) && input.unit !== 'Share') wrong('unit');
  if ((PARENT_OF[input.query] !== undefined) !== (input.parent !== undefined)) wrong('parent');
  if ((input.error === undefined) === (input.rows === undefined)) wrong('error、rows');
  if (input.error !== undefined && !CODE.test(input.error)) wrong('error');
}

/**
 * 存一次查詢（成功或失敗都存一列）。identities 是要從文字裡換掉的真帳號、身分證字號與姓名，一定要給。
 * 內容和同樣條件的上一次一樣時不重複存每一筆，只記和哪一次相同。
 */
export function recordFetch(db: DatabaseSync, input: FetchInput, identities: readonly Identity[], newId: () => string = randomUUID): Recorded {
  checkInput(input);
  const clean = redactRows(input.rows ?? [], identities);
  for (const text of [input.source, input.account, input.clientVersion, input.unit, input.error]) {
    if (text !== undefined && reveals(text, identities)) throw new TypeError('存帳務的參數裡看得到真的帳號或姓名');
  }
  return inTransaction(db, () => {
    const used = db.prepare('SELECT source, account_type FROM fetch WHERE account = ? LIMIT 1').get(input.account);
    if (used && (used.source !== input.source || used.account_type !== input.accountType)) throw new TypeError('這個代稱已經是別的帳戶');
    if (input.parent) {
      const parent = db.prepare("SELECT query, source, account, row_count FROM fetch WHERE id = ? AND status = 'ok'").get(input.parent.fetch) as { query: string; source: string; account: string; row_count: number } | undefined;
      const { seq } = input.parent;
      if (!parent || parent.query !== PARENT_OF[input.query] || parent.source !== input.source || parent.account !== input.account || !Number.isInteger(seq) || seq < 0 || seq >= parent.row_count) {
        throw new TypeError('明細的上一層不對：找不到那一次清單查詢的那一筆');
      }
    }
    const texts = input.error === undefined && clean ? clean.map((row) => JSON.stringify(row)) : [];
    const status = input.error !== undefined ? 'failed' : clean ? 'ok' : 'rejected';
    const hash = status === 'ok' ? hashRows(texts) : null;
    const where = [input.source, input.account, input.query, input.accountType, input.from ?? null, input.to ?? null, input.unit ?? null, input.parent?.fetch ?? null, input.parent?.seq ?? null];
    const last = status !== 'ok' ? undefined : db.prepare(`SELECT id, content_hash, same_as FROM fetch WHERE source = ? AND account = ? AND query = ? AND status = 'ok' AND account_type = ?
      AND day_from IS ? AND day_to IS ? AND unit IS ? AND parent_fetch IS ? AND parent_seq IS ? ORDER BY fetched_at DESC, rowid DESC LIMIT 1`).get(...where) as { id: string; content_hash: string; same_as: string | null } | undefined;
    const same = last && last.content_hash === hash ? last.same_as ?? last.id : null;
    const id = newId();
    db.prepare(`INSERT INTO fetch (id, source, query, account, account_type, trading_day, purpose, day_from, day_to, unit, parent_fetch, parent_seq, fetched_at, client_version, status, error, row_count, content_hash, same_as)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, input.source, input.query, input.account, input.accountType, input.tradingDay ?? null, input.purpose, input.from ?? null, input.to ?? null,
      input.unit ?? null, input.parent?.fetch ?? null, input.parent?.seq ?? null, input.fetchedAt, input.clientVersion, status, input.error ?? (clean ? null : 'identity'), texts.length, hash, same);
    if (same === null) {
      const insert = db.prepare('INSERT INTO raw_row (fetch_id, seq, json) VALUES (?, ?, ?)');
      texts.forEach((text, seq) => insert.run(id, seq, text));
    }
    return { id, stored: status === 'ok' ? (same === null ? 'rows' : 'same') : status };
  });
}

export interface SymbolFact {
  source: string;
  symbol: string;
  /** 市場，例如 TWSE、TPEX；查不到就不給。 */
  venue?: string | undefined;
  name?: string | undefined;
  currency: string;
  priceDecimals: number;
  quantityDecimals: number;
  multiplier: number;
  /** 哪一天查到的（交易所那邊的日子）。 */
  observedDay: string;
  observedAt: number;
}

/** 記下「代號是哪個市場、叫什麼」。和那個代號最近一次記的一樣就不記，回傳有沒有記。 */
export function recordSymbol(db: DatabaseSync, fact: SymbolFact, newId: () => string = randomUUID): boolean {
  const decimals = (n: number) => Number.isInteger(n) && n >= 0 && n <= MAX_DECIMALS;
  if (!CODE.test(fact.source) || !CODE.test(fact.symbol) || (fact.venue !== undefined && !/^[A-Z][A-Z0-9]{1,11}$/.test(fact.venue)) || !/^[A-Z]{3}$/.test(fact.currency) || !decimals(fact.priceDecimals)
    || !decimals(fact.quantityDecimals) || !Number.isSafeInteger(fact.multiplier) || fact.multiplier < 1 || !isDay(fact.observedDay) || !Number.isSafeInteger(fact.observedAt)) throw new TypeError('商品的資料不對');
  return inTransaction(db, () => {
    const values = [fact.venue ?? null, fact.name ?? null, fact.currency, fact.priceDecimals, fact.quantityDecimals, fact.multiplier] as const;
    const last = db.prepare('SELECT venue, name, currency, price_decimals, quantity_decimals, multiplier FROM symbol_fact WHERE source = ? AND symbol = ? ORDER BY observed_day DESC, observed_at DESC, rowid DESC LIMIT 1').get(fact.source, fact.symbol);
    if (last && JSON.stringify(Object.values(last)) === JSON.stringify(values)) return false;
    db.prepare('INSERT INTO symbol_fact (id, source, symbol, venue, name, currency, price_decimals, quantity_decimals, multiplier, observed_day, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(newId(), fact.source, fact.symbol, ...values, fact.observedDay, fact.observedAt);
    return true;
  });
}

/**
 * 補上找不到市場的代號：past 是以前在哪個市場（官方的下市清單），只給從來沒記過的；listed 是現在買賣得到的，給沒記過的和寫著已經不在的。
 * 兩份都可以是整份名單，呼叫的人不用知道帳務裡有哪幾檔；past 一個代號的幾筆要一起給。有補回 true，要再 rebuild。
 * 只比代號、不看來源：現在一個代號只有一個來源會記。
 */
export function recordPast(db: DatabaseSync, past: readonly SymbolFact[], listed: readonly SymbolFact[], newId?: () => string): boolean {
  const lost = new Map((db.prepare(`SELECT symbol, EXISTS (SELECT 1 FROM symbol_fact f WHERE f.symbol = i.symbol AND venue IS NOT NULL) AS seen FROM instrument i
    WHERE (SELECT venue FROM symbol_fact f WHERE f.symbol = i.symbol ORDER BY observed_day DESC, observed_at DESC, rowid DESC LIMIT 1) IS NULL`).all() as { symbol: string; seen: number }[]).map((r) => [r.symbol, r.seen]));
  const mine = [...past.filter((f) => lost.get(f.symbol) === 0), ...listed.filter((f) => lost.has(f.symbol))];
  return inTransaction(db, () => mine.filter((f) => recordSymbol(db, f, newId)).length > 0);
}

/** 使用者把一件對不上的事標成處理了（或改回沒處理）。重算與重抓都不會動到。 */
export function setCheckState(db: DatabaseSync, itemId: string, state: { handled: boolean; note?: string | undefined; at: number }): void {
  db.prepare('INSERT INTO check_state (item_id, handled, note, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (item_id) DO UPDATE SET handled = excluded.handled, note = excluded.note, updated_at = excluded.updated_at')
    .run(itemId, state.handled ? 1 : 0, state.note ?? null, state.at);
}
