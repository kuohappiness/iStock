// 真的帳號 ↔ 代稱（docs/tasks/accounting.md 3.4、AC-2-8）。對照只在保管處，一個帳戶一個值；資料庫裡只有代稱。
// - 第一次看到的帳戶照順序給代稱（sinopac-S1、F1、H1），存好對照才開始收集。
// - 對照只對「當初存的那一份資料庫」有效：保管處另外記著那一份最早一次查詢的編號（全域唯一）。資料庫是從別台搬來的、換回舊的、
//   刪掉之後又放回來的，編號對不上，全部的代稱都要使用者重新確認才收集，不然兩個人的帳會混在一起、分不開。
import type { AccountProgress, Identity } from '@istock/accounting';
import type { AccountType } from './shape.ts';

export interface Selector { account_type: AccountType; broker_id: string; account_id: string }
export interface KnownAccount { alias: string; type: AccountType; /** 使用者說這台沒有這個帳戶、或清掉的，是 undefined。 */ selector: Selector | undefined }
export interface AccountVault { names(): string[]; get(name: string): string | undefined; set(name: string, value: string): Promise<void> }

/** 保管處裡一個帳戶一個值，名稱從這裡開始。 */
export const ACCOUNT_PREFIX = 'sinopac-accounting.account-';
/** 對照是給哪一份資料庫的：最早一次查詢的編號。 */
export const DATABASE_NAME = 'sinopac-accounting.database';
const PREFIX = ACCOUNT_PREFIX;
export const SOURCE = 'sinopac';
const NONE = '-';
export const vaultName = (alias: string): string => `${PREFIX}${alias.slice(SOURCE.length + 1).toLowerCase()}`;
const aliasOf = (type: AccountType, n: number): string => `${SOURCE}-${type}${n}`;
export const typeOf = (alias: string): AccountType => alias.slice(SOURCE.length + 1, SOURCE.length + 2) as AccountType;
export const sameAccount = (a: Selector, b: Selector): boolean => a.account_type === b.account_type && a.broker_id === b.broker_id && a.account_id === b.account_id;

export function knownAccounts(vault: AccountVault): KnownAccount[] {
  return vault.names().flatMap((name): KnownAccount[] => {
    const m = name.startsWith(PREFIX) ? /^([sfh])([1-9]\d?)$/.exec(name.slice(PREFIX.length)) : null;
    if (!m) return [];
    const type = m[1]!.toUpperCase() as AccountType;
    const [broker_id, account_id] = (vault.get(name) ?? NONE).split('|');
    return [{ alias: aliasOf(type, Number(m[2])), type, selector: broker_id && account_id ? { account_type: type, broker_id, account_id } : undefined }];
  }).sort((a, b) => (a.alias < b.alias ? -1 : 1));
}
/** selector 是 undefined：記成「這台沒有這個帳戶」。 */
export const saveAccount = (vault: AccountVault, alias: string, selector: Selector | undefined): Promise<void> => vault.set(vaultName(alias), selector ? `${selector.broker_id}|${selector.account_id}` : NONE);

/** 資料庫裡還沒確認過對到誰的代稱。first：這份資料庫最早一次查詢的編號；和保管處記的不一樣，就全部要確認。 */
export const unconfirmed = (vault: AccountVault, progress: readonly Pick<AccountProgress, 'account'>[], first: string | undefined): string[] => {
  const names = new Set(vault.names());
  const known = first !== undefined && vault.get(DATABASE_NAME) === first;
  return progress.map((p) => p.account).filter((alias) => !known || !names.has(vaultName(alias)));
};

export interface BrokerAccounts { selectors: Selector[]; people: { person: string[]; name: string[] } }
/** 券商的帳戶清單讀成要用的；看不懂回 undefined。 */
export function readAccounts(value: unknown): BrokerAccounts | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: BrokerAccounts = { selectors: [], people: { person: [], name: [] } };
  const add = (list: string[], v: unknown) => { if (typeof v === 'string' && v.trim() !== '' && !list.includes(v.trim())) list.push(v.trim()); };
  for (const a of value as Record<string, unknown>[]) {
    if (typeof a !== 'object' || a === null) return undefined;
    add(out.people.person, a.person_id);
    add(out.people.name, a.username);
    const type = a.account_type;
    if (type !== 'S' && type !== 'F' && type !== 'H') continue;
    if (typeof a.broker_id !== 'string' || typeof a.account_id !== 'string' || !/^[^|]+$/.test(a.broker_id) || !/^[^|]+$/.test(a.account_id)) return undefined;
    out.selectors.push({ account_type: type, broker_id: a.broker_id, account_id: a.account_id });
  }
  return out;
}

/** 存之前要換掉的字。太短的姓名不換：會把不相干的字也換掉（姓名平常不會出現在帳務的回應裡，出現的話最後一關照樣擋身分證字號與帳號）。 */
export function identitiesOf(accounts: readonly { alias: string; selector: Selector }[], people: BrokerAccounts['people']): Identity[] {
  const long = (text: string) => text.length >= (/^[\x20-\x7e]*$/.test(text) ? 3 : 2);
  return [
    ...accounts.map(({ alias, selector }) => ({ real: selector.account_id, alias })),
    ...people.person.map((real) => ({ real, alias: 'person' })),
    ...people.name.filter(long).map((real) => ({ real, alias: 'holder' })),
  ];
}

export type Matched = { ok: true; accounts: { alias: string; type: AccountType; selector: Selector }[] } | { ok: false; reason: 'otherAccounts' | 'noAccounts' };
/** 登入後的帳戶清單對到代稱；沒看過的給新的代稱（used：資料庫裡用掉的）、存進保管處。一個認得的都沒有（換成別人的金鑰）就不收集。 */
export async function matchAccounts(vault: AccountVault, list: readonly Selector[], used: readonly string[]): Promise<Matched> {
  if (!list.length) return { ok: false, reason: 'noAccounts' };
  const mapped = knownAccounts(vault).filter((k) => k.selector);
  if (mapped.length && !mapped.some((k) => list.some((s) => sameAccount(s, k.selector!)))) return { ok: false, reason: 'otherAccounts' };
  const taken = new Set([...mapped.map((k) => k.alias), ...used]);
  const accounts: { alias: string; type: AccountType; selector: Selector }[] = [];
  for (const selector of list) {
    const type = selector.account_type;
    let alias = mapped.find((k) => sameAccount(selector, k.selector!))?.alias;
    if (!alias) {
      let n = 1;
      while (taken.has(aliasOf(type, n))) n++;
      alias = aliasOf(type, n);
      taken.add(alias);
      await saveAccount(vault, alias, selector);
    }
    accounts.push({ alias, type, selector });
  }
  return { ok: true, accounts };
}
