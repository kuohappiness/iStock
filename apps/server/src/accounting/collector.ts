// 帳務每天的收集（docs/tasks/accounting.md 第 2 段）：開關、什麼時候跑、跑的過程、狀態與管理指令。該查什麼在 schedule.ts，怎麼查在 collect.ts。
// - 每半分鐘看一次「現在在哪一段、資料庫裡缺什麼」，缺的就跑：伺服器重開、斷電、當晚失敗，都是同一個算法補回來。
// - 一次收集：等看盤那支說還有連線可以用 → 開帳務的 shioaji → 查、存 → 關掉、登出、它的檔整個刪掉。和探針共用一把鎖，同時只有一支。
// - 設定（accounting/state.json）只有開關、失敗次數與代稱；真的帳號只在保管處。開關跟著這台電腦：資料庫搬到別台，開關是關的。
// - 任何錯誤都只讓這次收集失敗：不影響行情、不影響伺服器。log 只有事件、原因的代碼與個數。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ACCOUNTING_SECRETS, cleanupAccounting, openAccountingSession } from '@istock/adapter-sinopac';
import type { AccountingOpenFailure, AccountingSession, AccountingSessionOptions } from '@istock/adapter-sinopac';
import type { AccountProgress } from '@istock/accounting';
import type { Instrument } from '@istock/model';
import { AdminError } from '../admin/channel.ts';
import type { AdminCommand } from '../admin/channel.ts';
import type { Logger } from '../core/log.ts';
import type { Platform } from '../platform/index.ts';
import { identitiesOf, knownAccounts, matchAccounts, readAccounts, saveAccount, SOURCE, typeOf, unconfirmed } from './accounts.ts';
import type { AccountVault, BrokerAccounts, Selector } from './accounts.ts';
import { createCollect, parseReply, runBackfill, Stop } from './collect.ts';
import type { Account, BackfillResult, FieldChange, StopReason } from './collect.ts';
import { removeLeft, wait } from './command.ts';
import type { AccountingGate } from './command.ts';
import { AccountingDbError, openAccountingDb } from './db.ts';
import type { AccountingDb } from './db.ts';
import { at, backfillNext, dayOf, dueKinds, nextTry, realizedRanges, recheckDue, retryAt, slotAt, usDay } from './schedule.ts';
import type { Attempts, Days, DueKind, Slot } from './schedule.ts';
import type { AccountType } from './shape.ts';

/** 沒收成的原因。前面幾種是這裡判斷的，其他的是開 shioaji 與查詢時的（accounting.ts、collect.ts）。 */
export type RunReason = 'ok' | 'some' | 'otherAccounts' | 'noAccounts' | 'accounts' | 'vault' | 'identity' | 'db' | 'error' | StopReason | AccountingOpenFailure;
type Tried = Attempts & { /** 代稱/哪一種 → 錯誤的代碼。 */ failed?: Record<string, string> };
interface LastRun { at: number; slot: string; reason: RunReason; detail?: string; seconds: number; requests: number; connections?: { before?: number | undefined; after?: number | undefined } }
interface Saved {
  v: 1;
  on: boolean;
  /** 每一段（schedule.ts 的 Slot.id，往回補是「日子/backfill」）失敗幾次。 */
  tried: Record<string, Tried>;
  /** 價格寫法核對的結果。hold：不一樣，往回補停著等人看。 */
  prices?: { same: number; near: number; other: number };
  checked?: boolean;
  hold?: boolean;
  /** 往回補被券商拒絕的是哪幾天（同一個帳戶）。 */
  refused: Record<string, string[]>;
  changes: (FieldChange & { day: string })[];
  /** 被限流的那天不再查。 */
  limited?: string;
  /** 登入後一個認得的帳戶都沒有。 */
  other?: boolean;
  last?: LastRun;
}

export interface CollectorServerOptions {
  dataDir: string;
  platform: Pick<Platform, 'preparePrivateDir'>;
  /** 這個平台驗過帳務那支的下單鎖了沒；沒有就不收集。 */
  supported: boolean;
  vault(): AccountVault;
  log: Logger;
  gate: AccountingGate;
  /** 上次留下的帳務 shioaji 清完了（探針的 begin）。 */
  ready(): Promise<void>;
  /** 看盤那支問到的：這個人現在在永豐那邊有幾條連線；問不到是 undefined。 */
  connections(): Promise<number | undefined>;
  /** 行情那邊因為券商說超過限制而停著。 */
  marketLimited(): boolean;
  /** 台股、期貨、美股的交易日。 */
  days: { tw: Days; futures?: Days | undefined; us?: Days | undefined };
  instruments(): readonly Pick<Instrument, 'symbol' | 'venue' | 'name' | 'currency' | 'priceDecimals'>[];
  nowMs?: (() => number) | undefined;
  /** 測試換掉。 */
  session?: Partial<AccountingSessionOptions> | undefined;
  sleep?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined;
  tickMs?: number | undefined;
}
export interface AccountingCollector {
  commands: Record<string, AdminCommand>;
  /** 伺服器起來了：開始看時間。 */
  begin(): void;
  close(): Promise<void>;
  /** 看一次現在該不該跑（測試直接叫）；跑的話等它跑完。 */
  tick(): Promise<void>;
}

const MINUTE = 60_000;
const TICK_MS = 30_000;
/** 💡 券商那邊已經有這麼多條連線就先不開（一個人最多 5 條）；隔多久再看。 */
const MAX_CONNECTIONS = 4;
const CONNECTIONS_WAIT_MS = 5 * MINUTE;
/** 登出後多久看連線退回去了沒。 */
const CONNECTIONS_AFTER_MS = 30_000;
/** 💡 往回補一個晚上最多跑多久、失敗了最多試幾次、隔多久、同一個月幾天都被拒絕就當成券商不給更早的。 */
const BACKFILL_MS = 60 * MINUTE;
const BACKFILL_TRIES = 3;
const BACKFILL_WAIT_MS = 20 * MINUTE;
const REFUSED_DAYS = 3;
const KEEP_TRIED = 200;
/** 伺服器停下時最多等多久（和探針一樣）。 */
const CLOSE_MS = 12_000;
/** 換電腦確認時，查到的帳戶清單留多久。 */
const CONFIRM_MS = 10 * MINUTE;

export interface AccountStatus {
  alias: string; type: AccountType;
  lastAt: number | undefined;
  /** 每一種存了幾天、最後是哪一天。 */
  kinds: { kind: DueKind; days: number; last: string | undefined }[];
  /** 缺的日子（只數證券與期貨帳戶；最近的在前面，最多 20 天），與一共幾天。 */
  missing: { day: string; kinds: { kind: DueKind; reason: string }[] }[];
  missingDays: number;
  /** 已實現查過的範圍：從哪天到哪天沒有洞；gap 是後面還有沒查的。 */
  realized: { from: string; through: string; gap: boolean } | undefined;
  backfill: 'done' | 'limit' | 'more' | 'none';
  suspicious: number; missingLots: number; unknownVenue: number;
  checks: AccountProgress['checks'];
}
export interface CollectStatus {
  supported: boolean; on: boolean; hasKey: boolean;
  /** 設定檔讀不懂（當成關著）。 */
  broken: boolean;
  running: { progress: string; seconds: number } | undefined;
  /** 該跑、但先等著的原因。 */
  waiting: 'connections' | 'probe' | 'marketLimited' | undefined;
  limited: boolean;
  /** 要先確認的代稱；other 是登入後看到的帳戶都不認得。 */
  confirm: string[]; other: boolean;
  hold: boolean; prices: Saved['prices'];
  /** 最近一次往回補為什麼停下來；補完了、時間到了的不算。 */
  backfillError: string | undefined;
  changes: Saved['changes'];
  last: LastRun | undefined;
  /** 下一次什麼時候。 */
  next: number | undefined;
  /** 資料庫打不開的代碼。 */
  dbError: string | undefined;
  accounts: AccountStatus[];
}
export interface ConfirmStatus {
  running: boolean; progress?: string | undefined; error?: string | undefined;
  /** 已經對好的。 */
  mapped: { alias: string; type: AccountType; tail: string | undefined }[];
  /** 要對的代稱，與券商那邊的帳戶（tail 是帳號最後兩碼）。 */
  aliases: { alias: string; type: AccountType }[];
  choices: { n: number; type: AccountType; tail: string }[];
}

export function createAccountingCollector(options: CollectorServerOptions): AccountingCollector {
  const { log } = options;
  const nowMs = options.nowMs ?? Date.now;
  const sleep = options.sleep ?? wait;
  const dir = join(options.dataDir, 'accounting');
  const dbFile = join(dir, 'accounting.sqlite');
  const stateFile = join(dir, 'state.json');
  const shioajiDir = join(options.dataDir, 'accounting-shioaji');
  const { tw, futures, us } = options.days;

  // ---- 設定 ----
  let broken = false;
  const fresh = (): Saved => ({ v: 1, on: false, tried: {}, refused: {}, changes: [] });
  const load = (): Saved => {
    if (!existsSync(stateFile)) return fresh();
    try {
      const value = JSON.parse(readFileSync(stateFile, 'utf8')) as Saved;
      if (value.v === 1 && typeof value.on === 'boolean') return { ...fresh(), ...value };
    } catch { /* 看不懂：當成關著，狀態會說 */ }
    broken = true;
    log.warn('accounting.state-unreadable');
    return fresh();
  };
  let saved = load();
  const prepare = (path: string) => { if (!existsSync(path)) { mkdirSync(path, { recursive: true }); options.platform.preparePrivateDir(path); } };
  const save = () => {
    prepare(dir);
    const kept = Object.entries(saved.tried).sort(([a], [b]) => (a < b ? 1 : -1)).slice(0, KEEP_TRIED);
    saved = { ...saved, tried: Object.fromEntries(kept) };
    // flush：寫進硬碟才換名，斷電不會留下空的檔。
    writeFileSync(`${stateFile}.tmp`, JSON.stringify(saved), { flush: true });
    renameSync(`${stateFile}.tmp`, stateFile);
    broken = false;
  };

  // ---- 狀態 ----
  let closed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let job: { progress: string; startedAt: number; stop: AbortController; done: Promise<void> } | undefined;
  let waiting: { reason: NonNullable<CollectStatus['waiting']>; until: number } | undefined;
  let progress: AccountProgress[] | undefined;
  let dbError: string | undefined;
  let pending: { at: number; selectors: Selector[] } | undefined;
  let confirmError: string | undefined;

  const hasKey = () => !!options.vault().get(ACCOUNTING_SECRETS.apiKey) && !!options.vault().get(ACCOUNTING_SECRETS.secretKey);
  const mapped = () => knownAccounts(options.vault()).filter((k) => k.selector);
  const progressOf = (alias: string) => progress?.find((p) => p.account === alias);
  const codeOf = (error: unknown): string => (error instanceof AccountingDbError ? error.code : 'error');

  /** 從資料庫算進度。還沒有資料庫就是空的。 */
  let reading: Promise<void> | undefined;
  const readDb = () => (reading ??= (async () => {
    let db: AccountingDb | undefined;
    try {
      if (existsSync(dbFile)) { db = await openAccountingDb(dbFile, options.platform.preparePrivateDir); progress = await db.call('progress', undefined); } else progress = [];
      dbError = undefined;
    } catch (error) {
      dbError = codeOf(error);
      log.warn('accounting.db-failed', { code: dbError });
    } finally { await db?.close(); reading = undefined; }
  })());

  // ---- 這一段該做什麼 ----
  const refusedOut = (alias: string) => (saved.refused[alias]?.length ?? 0) >= REFUSED_DAYS;
  const wantsBackfill = () => !saved.hold && !!progress?.some((p) => mapped().some((k) => k.alias === p.account) && !refusedOut(p.account) && backfillNext(p.realized));
  /** 這一段還缺、而且還值得再試的：期貨與複委託被券商明確拒絕的（例如沒簽同意書），這一段不再試，不然每天白登入好幾次。 */
  const openKinds = (slot: Slot, alias: string, type: AccountType, now: number): DueKind[] => {
    const failed = saved.tried[slot.id]?.failed ?? {};
    return dueKinds(slot, type, progressOf(alias), now, us).filter((kind) => type === 'S' || !/^http-4/.test(failed[`${alias}/${kind}`] ?? ''));
  };
  const anyOpen = (slot: Slot, now: number) => { const known = mapped(); return known.length ? known.some((a) => openKinds(slot, a.alias, a.type, now).length > 0) : slot.kind !== 'close'; };
  /** 可疑的、已經隔夠久、可以再查一次的。 */
  const recheckNow = (slot: Slot, alias: string, now: number) => { const r = recheckDue(slot, progressOf(alias), saved.tried[slot.id]); return r && now >= r.at ? r.list : []; };
  interface Plan { slot: Slot; what: 'collect' | 'backfill'; /** 有要再查一次的可疑。 */ recheck: boolean }
  const planOf = (now: number): Plan | undefined => {
    const slot = slotAt(now, tw, futures);
    if (!slot) return undefined;
    const recheck = mapped().some((a) => recheckNow(slot, a.alias, now).length > 0);
    // 第一次還不知道有哪些帳戶：晚上登入了才知道（anyOpen）。
    const next = nextTry(slot, saved.tried[slot.id]);
    if (recheck || (next !== undefined && now >= next && anyOpen(slot, now))) return { slot, what: 'collect', recheck };
    if (slot.kind === 'close' || !wantsBackfill()) return undefined;
    const back = saved.tried[`${slot.day}/backfill`];
    return !back || (back.n < BACKFILL_TRIES && now >= back.nextAt) ? { slot, what: 'backfill', recheck: false } : undefined;
  };

  // ---- 跑 ----
  const links = (signal: AbortSignal) => new Promise<number | undefined>((resolve) => {
    const stop = () => resolve(undefined);
    if (signal.aborted) { stop(); return; }
    signal.addEventListener('abort', stop, { once: true });
    options.connections().then(resolve, stop).finally(() => signal.removeEventListener('abort', stop));
  });
  const open = async (signal: AbortSignal): Promise<{ ok: true; session: AccountingSession } | { ok: false; reason: RunReason; detail?: string }> => {
    prepare(shioajiDir);
    const opened = await openAccountingSession({ secret: (name) => options.vault().get(name), dir: shioajiDir, today: () => dayOf(nowMs()), log, signal, parse: parseReply, ...options.session });
    if (opened.ok) {
      signal.addEventListener('abort', () => { void opened.session.close(); }, { once: true });
      return opened;
    }
    return { ok: false, reason: opened.reason, ...(opened.exit?.kinds.length ? { detail: opened.exit.kinds.join('、') } : {}) };
  };
  const accountList = async (session: AccountingSession): Promise<BrokerAccounts | undefined> => {
    const got = await session.client.get<unknown>('/api/v1/auth/accounts');
    return got.ok ? readAccounts(got.value) : undefined;
  };

  interface Outcome { reason: RunReason; detail?: string; requests: number; failed: Record<string, string>; backfill?: BackfillResult | undefined }
  const work = async ({ slot, what }: Plan, session: AccountingSession, db: AccountingDb, signal: AbortSignal, say: (text: string) => void): Promise<Outcome> => {
    const none = { requests: 0, failed: {} };
    say('查帳戶');
    const list = await accountList(session);
    if (!list) return { ...none, reason: signal.aborted ? 'cancelled' : 'accounts' };
    let matched;
    try { matched = await matchAccounts(options.vault(), list.selectors, (progress ?? []).map((p) => p.account)); } catch { return { ...none, reason: 'vault' }; }
    if (!matched.ok) { if (matched.reason === 'otherAccounts') saved.other = true; return { ...none, reason: matched.reason }; }
    const { accounts } = matched;
    const seen = new Set<string>();
    const collect = createCollect({
      client: session.client, db, identities: identitiesOf(accounts, list.people), alive: session.alive, signal, now: nowMs, sleep,
      onCodes: async (codes) => {
        const fresh = new Set(codes.filter((c) => !seen.has(c)));
        if (!fresh.size) return;
        for (const c of fresh) seen.add(c);
        const observed = { observedDay: dayOf(nowMs()), observedAt: Math.round(nowMs() * 1000) };
        const facts = options.instruments().filter((i) => fresh.has(i.symbol) && (i.venue === 'TWSE' || i.venue === 'TPEX'))
          .map((i) => ({ source: SOURCE, symbol: i.symbol, venue: i.venue, name: i.name, currency: i.currency, priceDecimals: i.priceDecimals, quantityDecimals: 0, multiplier: 1, ...observed }));
        if (facts.length) await db.call('symbols', { facts });
      },
    });
    const outcome = (reason: RunReason, backfill?: BackfillResult): Outcome => {
      // 這次看過的種類以這次為準：修好了、券商改回來了就不再列。
      const old = saved.changes;
      saved.changes = [
        ...old.filter((c) => !collect.out.checked.has(`${c.type}.${c.kind}`)),
        ...[...collect.out.changes.values()].map((c) => ({ ...c, day: old.find((o) => o.type === c.type && o.kind === c.kind && o.field === c.field)?.day ?? dayOf(nowMs()) })),
      ];
      return { reason, requests: collect.out.requests, failed: Object.fromEntries(collect.out.failed), backfill };
    };
    let backfill: BackfillResult | undefined;
    try {
      if (what === 'collect') {
        for (const account of accounts) {
          say(`${account.alias}：每天的`);
          const mine = progressOf(account.alias);
          const now = nowMs();
          await collect.daily(slot, account, openKinds(slot, account.alias, account.type, now), realizedRanges(now, tw, mine?.realized?.next), us ? usDay(now, us) : undefined, recheckNow(slot, account.alias, now));
        }
      }
      say('整理');
      await db.call('rebuild', undefined);
      progress = await db.call('progress', undefined);
      if (slot.kind !== 'close' && !saved.hold) {
        backfill = await runBackfill({
          collect, db, signal, accounts, progress, now: nowMs, checked: saved.checked === true, finished: refusedOut, progressText: say,
          until: Math.min(nowMs() + BACKFILL_MS, slot.until - 15 * MINUTE),
        });
      }
      // 每天的都查到了，只有往回補斷掉：這一次算成功，往回補自己記（被限流的，兩種都停）。
      return outcome(backfill?.stopped && (what === 'backfill' || backfill.stopped === 'limited') ? backfill.stopped : 'ok', backfill);
    } catch (error) {
      if (!(error instanceof Stop)) throw error;
      return outcome(error.reason, backfill);
    } finally {
      // 查到一半停下來的也重算：已經存的看得到，下一次從資料庫算缺什麼。伺服器要停的不等，下次打開時會重算。
      progress = undefined;
      if (!signal.aborted) { await db.call('rebuild', undefined); progress = await db.call('progress', undefined); }
    }
  };

  /** 跑完之後記下：還缺就等一下再試，不缺就清掉失敗次數。 */
  const settle = ({ slot, what, recheck }: Plan, outcome: Outcome) => {
    const now = nowMs();
    const { reason, failed, backfill } = outcome;
    if (reason === 'limited') saved.limited = dayOf(now);
    if (what === 'collect') {
      const before = saved.tried[slot.id];
      const rechecks = (before?.rechecks ?? 0) + (recheck ? 1 : 0);
      saved.tried[slot.id] = { n: 0, nextAt: now + MINUTE, reason, rechecks, ...(Object.keys(failed).length ? { failed } : {}) };
      if (anyOpen(slot, now)) {
        const n = (before?.n ?? 0) + 1;
        Object.assign(saved.tried[slot.id]!, { n, nextAt: retryAt(slot.kind, n, now), reason: reason === 'ok' ? 'some' : reason });
      }
    }
    if (backfill) {
      if (backfill.prices) { saved.prices = backfill.prices; if (backfill.end !== 'prices' && (backfill.prices.same > 0 || backfill.end === 'done')) saved.checked = true; }
      if (backfill.end === 'prices') saved.hold = true;
      const f = backfill.failed;
      if (f && /^http-4(?!01|03|04|08)/.test(f.error)) saved.refused[f.alias] = [...new Set([...saved.refused[f.alias] ?? [], slot.day])].slice(-REFUSED_DAYS);
    }
    if (backfill || what === 'backfill') {
      const id = `${slot.day}/backfill`;
      const n = (saved.tried[id]?.n ?? 0) + 1;
      // 時間到了的，今晚就到這裡。
      saved.tried[id] = { n: backfill?.end === 'later' ? BACKFILL_TRIES : n, nextAt: now + BACKFILL_WAIT_MS, reason: backfill ? backfill.failed?.error ?? backfill.end : reason };
    }
  };

  const run = async (plan: Plan, signal: AbortSignal, say: (text: string) => void): Promise<void> => {
    const began = performance.now();
    const startedAt = nowMs();
    const before = await links(signal);
    if (signal.aborted) return;
    if (before !== undefined && before >= MAX_CONNECTIONS) { waiting = { reason: 'connections', until: nowMs() + CONNECTIONS_WAIT_MS }; log.info('accounting.collect-wait', { reason: 'connections' }); return; }
    let outcome: Outcome = { reason: 'error', requests: 0, failed: {} };
    let db: AccountingDb | undefined;
    let session: AccountingSession | undefined;
    let after: number | undefined;
    try {
      say('打開資料庫');
      db = await openAccountingDb(dbFile, options.platform.preparePrivateDir);
      dbError = undefined;
      progress = await db.call('progress', undefined);
      say('啟動帳務的 shioaji、登入');
      const opened = await open(signal);
      if (opened.ok) { session = opened.session; outcome = await work(plan, session, db, signal, say); } else outcome = { ...outcome, reason: opened.reason, ...(opened.detail ? { detail: opened.detail } : {}) };
    } catch (error) {
      if (error instanceof AccountingDbError) { dbError = error.code; outcome = { ...outcome, reason: 'db', detail: error.code }; }
      // 只記種類：訊息可能帶內容。
      else log.warn('accounting.collect-error', { name: error instanceof Error ? error.name : 'unknown' });
    } finally {
      say('關掉帳務的 shioaji、登出');
      await session?.close();
      if (!(await removeLeft(shioajiDir))) log.warn('accounting.remove-failed');
      await db?.close();
    }
    // 伺服器要停、使用者關掉的，不算失敗：下次重新算缺什麼。
    if (!(signal.aborted && outcome.reason !== 'ok')) settle(plan, outcome);
    if (session && !signal.aborted) {
      say('看永豐那邊的連線退回去了沒');
      await sleep(CONNECTIONS_AFTER_MS, signal);
      after = await links(signal);
      if (before !== undefined && after !== undefined && after > before) log.warn('accounting.connections-left', { before, after });
    }
    const seconds = Math.round((performance.now() - began) / 1000);
    saved.last = { at: startedAt, slot: plan.what === 'backfill' ? `${plan.slot.day}/backfill` : plan.slot.id, reason: signal.aborted ? 'cancelled' : (plan.what === 'collect' ? saved.tried[plan.slot.id]?.reason as RunReason | undefined : undefined) ?? outcome.reason, ...(outcome.detail ? { detail: outcome.detail } : {}), seconds, requests: outcome.requests, ...(before === undefined && after === undefined ? {} : { connections: { before, after } }) };
    log.info('accounting.collect', { slot: saved.last.slot, reason: saved.last.reason, requests: outcome.requests, failed: Object.keys(outcome.failed).length, backfill: outcome.backfill?.end ?? null, seconds });
    save();
  };

  /** 開始一件背景的工作（收集、或換電腦確認時的登入）。同時只有一件，和探針共用一把鎖。 */
  const start = (fn: (signal: AbortSignal, say: (text: string) => void) => Promise<void>): Promise<void> => {
    const stop = new AbortController();
    const mine = { progress: '準備', startedAt: performance.now(), stop, done: Promise.resolve() };
    job = mine;
    options.gate.holder = 'collect';
    mine.done = (async () => {
      try {
        await options.ready();
        await reading;
        if (!stop.signal.aborted) await fn(stop.signal, (text) => { mine.progress = text; });
      } catch (error) {
        log.warn('accounting.collect-error', { name: error instanceof Error ? error.name : 'unknown' });
      } finally { job = undefined; options.gate.holder = undefined; }
    })();
    return mine.done;
  };

  const tick = async (): Promise<void> => {
    if (closed || !saved.on || !options.supported || job || !hasKey()) return;
    const now = nowMs();
    if (!slotAt(now, tw, futures) || saved.limited === dayOf(now) || saved.other) return;
    if (waiting && now < waiting.until) return;
    if (!progress) await readDb();
    if (!progress || job || closed || !saved.on || unconfirmed(options.vault(), progress).length) return;
    const plan = planOf(nowMs());
    waiting = undefined;
    if (!plan) return;
    if (options.gate.holder) { waiting = { reason: 'probe', until: now + MINUTE }; return; }
    if (options.marketLimited()) { waiting = { reason: 'marketLimited', until: now + CONNECTIONS_WAIT_MS }; return; }
    await start((signal, say) => run(plan, signal, say));
  };
  const safeTick = () => tick().catch((error: unknown) => { log.warn('accounting.collect-error', { name: error instanceof Error ? error.name : 'unknown' }); });

  const stopJob = async () => {
    if (!job) return;
    const { done, stop } = job;
    stop.abort();
    let late: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([done, new Promise<void>((resolve) => { late = setTimeout(resolve, CLOSE_MS); })]);
    clearTimeout(late);
  };

  // ---- 狀態 ----
  const accountStatus = (p: AccountProgress, now: number): AccountStatus => {
    const type = typeOf(p.account);
    const slot = slotAt(now, tw, futures);
    const kinds: DueKind[] = type === 'S' ? ['balance', 'settlements', 'positions'] : type === 'F' ? ['margin', 'positions'] : ['balance', 'settlements', 'positions'];
    const have = kinds.map((kind) => ({ kind, days: new Set(p.days[kind] ?? []) }));
    // 從第一天有資料、或第一天試過沒查到的起算：一次都沒查到過的帳戶也看得到缺。
    const failedDays = Object.entries(saved.tried).flatMap(([id, t]) => (Object.keys(t.failed ?? {}).some((k) => k.startsWith(`${p.account}/`)) ? [id.slice(0, 10)] : []));
    const all = [...have.flatMap((h) => [...h.days]), ...p.unsettled.map((u) => u.day), ...failedDays].sort();
    const days = type === 'F' ? futures : tw;
    const missing: AccountStatus['missing'] = [];
    let missingDays = 0;
    if (type !== 'H' && days && all.length) {
      const pending = slot ? dueKinds(slot, type, p, now, us) : [];
      // 今天的還沒到時間就不算缺；正在補的那一天，還補得到的那幾種也不算。
      const last = type === 'F' ? (now >= at(dayOf(now), '15:00') ? dayOf(now) : days.previous(dayOf(now))) : now >= at(dayOf(now), '20:30') ? dayOf(now) : days.previous(dayOf(now));
      for (let day = days.isOpen(last) ? last : days.previous(last); day >= all[0]!; day = days.previous(day)) {
        const gone = have.filter((h) => !h.days.has(day) && !(slot?.day === day && pending.includes(h.kind)));
        if (!gone.length) continue;
        missingDays++;
        if (missing.length >= 20) continue;
        const tried = saved.tried[`${day}/${type === 'F' ? 'close' : 'daily'}`];
        const state = p.unsettled.find((u) => u.day === day)?.state;
        missing.push({ day, kinds: gone.map(({ kind }) => ({ kind, reason: (kind === 'positions' && state !== undefined ? state : undefined) ?? tried?.failed?.[`${p.account}/${kind}`] ?? (tried && tried.reason !== 'ok' ? tried.reason : 'notRun') })) });
      }
    }
    const r = p.realized;
    return {
      alias: p.account, type, lastAt: p.lastFetchedAt, kinds: have.map(({ kind, days: d }) => ({ kind, days: d.size, last: [...d].sort().at(-1) })), missing, missingDays,
      realized: r && { from: r.from, through: new Date(Date.parse(`${r.next}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10), gap: r.next <= tw.previous(dayOf(now)) },
      backfill: !r ? 'none' : !backfillNext(r) ? 'done' : refusedOut(p.account) ? 'limit' : 'more',
      suspicious: p.recheck.length, missingLots: p.missingLots.length, unknownVenue: p.unknownVenue, checks: p.checks,
    };
  };
  const nextRun = (now: number): number | undefined => {
    if (!saved.on || !options.supported) return undefined;
    const slot = slotAt(now, tw, futures);
    if (slot && slot.kind !== 'close') {
      const next = anyOpen(slot, now) ? nextTry(slot, saved.tried[slot.id]) : undefined;
      if (next !== undefined) return Math.max(next, now);
    }
    const today = dayOf(now);
    const day = tw.isOpen(today) && now < at(today, '20:30') ? today : tw.next(today);
    return at(day, '20:30');
  };
  const backfillError = () => {
    const last = Object.keys(saved.tried).filter((id) => id.endsWith('/backfill')).sort().at(-1);
    const reason = last && saved.tried[last]!.reason;
    return reason && !['done', 'later', 'prices', 'ok'].includes(reason) ? reason : undefined;
  };
  const status = async (): Promise<CollectStatus> => {
    if (!progress && !job) await readDb();
    const now = nowMs();
    return {
      supported: options.supported, on: saved.on, hasKey: hasKey(), broken, running: job && { progress: job.progress, seconds: Math.round((performance.now() - job.startedAt) / 1000) },
      waiting: waiting && now < waiting.until ? waiting.reason : undefined, limited: saved.limited === dayOf(now),
      confirm: progress ? unconfirmed(options.vault(), progress) : [], other: saved.other === true, hold: saved.hold === true, prices: saved.prices, backfillError: backfillError(), changes: saved.changes, last: saved.last, next: nextRun(now), dbError,
      accounts: (progress ?? []).map((p) => accountStatus(p, now)),
    };
  };

  // ---- 換電腦的確認（AC-2-8）----
  const confirmStatus = async (): Promise<ConfirmStatus> => {
    if (!progress && !job) await readDb();
    if (pending && nowMs() - pending.at > CONFIRM_MS) pending = undefined;
    const known = knownAccounts(options.vault());
    const need = saved.other ? [...new Set([...known.filter((k) => k.selector).map((k) => k.alias), ...unconfirmed(options.vault(), progress ?? [])])] : unconfirmed(options.vault(), progress ?? []);
    const tail = (s: Selector) => s.account_id.slice(-2);
    return {
      running: job !== undefined, progress: job?.progress, error: confirmError, mapped: known.map((k) => ({ alias: k.alias, type: k.type, tail: k.selector && tail(k.selector) })),
      aliases: need.map((alias) => ({ alias, type: typeOf(alias) })), choices: (pending?.selectors ?? []).map((s, i) => ({ n: i + 1, type: s.account_type, tail: tail(s) })),
    };
  };
  const login = async (signal: AbortSignal, say: (text: string) => void) => {
    let session: AccountingSession | undefined;
    try {
      const links4 = await links(signal);
      if (links4 !== undefined && links4 >= MAX_CONNECTIONS) { confirmError = 'connections'; return; }
      say('啟動帳務的 shioaji、登入');
      const opened = await open(signal);
      if (!opened.ok) { confirmError = opened.reason; return; }
      session = opened.session;
      const list = await accountList(session);
      if (list?.selectors.length) pending = { at: nowMs(), selectors: list.selectors }; else confirmError = 'accounts';
    } finally {
      await session?.close();
      if (!(await removeLeft(shioajiDir))) log.warn('accounting.remove-failed');
    }
  };
  const accept = async (choose: unknown): Promise<void> => {
    const { aliases, choices } = await confirmStatus();
    if (!pending) throw new AdminError('帳戶清單過期了：再跑一次 accounting-confirm');
    const picks = typeof choose === 'object' && choose !== null ? choose as Record<string, unknown> : {};
    const used = new Set<number>();
    const result = aliases.map(({ alias, type }) => {
      const n = picks[alias];
      if (n === 0) return { alias, selector: undefined };
      const choice = choices.find((c) => c.n === n);
      if (!choice || choice.type !== type || used.has(choice.n)) throw new AdminError('選的帳戶不對：種類要一樣，一個帳戶只能選一次');
      used.add(choice.n);
      return { alias, selector: pending!.selectors[choice.n - 1] };
    });
    for (const { alias, selector } of result) await saveAccount(options.vault(), alias, selector);
    pending = undefined;
    delete saved.other;
    save();
  };

  const need = (what: string) => {
    if (closed) throw new AdminError('伺服器正在停');
    if (!options.supported) throw new AdminError(`這個平台還不能${what}：帳務那支 shioaji 的下單鎖還沒在這個平台驗過`);
    if (!hasKey()) throw new AdminError('保管處裡沒有帳務的金鑰：照安裝說明〈帳務專用的金鑰〉先存');
  };

  return {
    tick,
    begin() { timer ??= setInterval(() => { void safeTick(); }, options.tickMs ?? TICK_MS); timer.unref?.(); void safeTick(); },
    async close() { closed = true; clearInterval(timer); await stopJob(); await reading; },
    commands: {
      'accounting-auto': async (args) => {
        if (typeof args.on !== 'boolean') throw new AdminError('要寫 on 或 off');
        if (args.on) need('收集帳務');
        saved.on = args.on;
        save();
        log.info('accounting.auto', { on: args.on });
        // 關掉：正在查的停下、登出、它的檔刪掉，這裡等到做完。
        if (!args.on) await stopJob(); else void safeTick();
        return status();
      },
      'accounting-status': status,
      'accounting-backfill': async () => {
        need('收集帳務');
        if (!saved.on) throw new AdminError('每天的收集還沒打開：先跑 accounting-auto on');
        saved.checked = true;
        saved.refused = {};
        delete saved.hold;
        for (const id of Object.keys(saved.tried)) if (id.endsWith('/backfill')) delete saved.tried[id];
        save();
        void safeTick();
        return status();
      },
      'accounting-confirm': async (args) => {
        if (args.action === 'accept') { await accept(args.choose); void safeTick(); return confirmStatus(); }
        const now = await confirmStatus();
        if (args.action === 'start' && now.aliases.length && !now.choices.length) {
          need('確認帳戶');
          if (job || options.gate.holder) throw new AdminError('帳務的 shioaji 正在用：等它跑完再試');
          confirmError = undefined;
          void start(login);
        }
        return confirmStatus();
      },
      'accounting-delete': async (args) => {
        if (args.sure !== true) throw new AdminError('要再輸入一次確認');
        if (options.gate.holder === 'probe') throw new AdminError('accounting-probe 還在跑：等它跑完');
        saved.on = false;
        await stopJob();
        await reading;
        if (job) throw new AdminError('收集還沒停下來：等一下再試');
        try { cleanupAccounting(shioajiDir, log, options.session?.platform); } catch { log.warn('accounting.cleanup-failed'); }
        let removed = true;
        for (const path of [dir, shioajiDir]) {
          try { await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { removed = false; }
          if (existsSync(path)) removed = false;
        }
        saved = fresh();
        broken = false;
        progress = undefined;
        dbError = undefined;
        pending = undefined;
        for (const { alias, selector } of knownAccounts(options.vault())) if (selector) await saveAccount(options.vault(), alias, undefined);
        log.info('accounting.deleted', { removed });
        return { removed };
      },
    },
  };
}
