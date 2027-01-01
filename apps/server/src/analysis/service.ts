// 交易分析在伺服器這一端（docs/tasks/trade-analysis.md 3.10、第 3 段）：帳務是收集那邊開著檔時順便讀好的（../accounting/collector.ts 的 books），
// 交給背景執行緒算（calculator.ts、worker.ts），算好的留在那裡回答畫面，一陣子沒人問就先放掉（resting.ts）；這裡只傳話、記「現在是哪一份」。
// - 帳務有新的、行情更新到新的一天：只記下「有新的」（state 的 outdated），有人打開那一頁來問才算；使用者自己改設定的馬上算。算好以前，上一份照樣查得到。
//   算一次要好幾百 MB，晚上收集時會變好幾次，大多沒有人在看。
// - 只放在記憶體。log 只有種類、秒數：沒有代號、金額，也不寫查了什麼。
import { randomUUID } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { join } from 'node:path';
import { checkEdit } from '@istock/accounting';
import type { UserEdit } from '@istock/accounting';
import type { AnalysisCommandResult, AnalysisState, Micros, TradingDay } from '@istock/model';
import { AdminError } from '../admin/channel.ts';
import type { AdminCommand } from '../admin/channel.ts';
import type { BooksSource } from '../accounting/collector.ts';
import type { Logger } from '../core/log.ts';
import { dailyThrough, eventsMissing, eventsSeen } from '../sources/exchange.ts';
import { sharesKey, sharesThrough } from '../sources/share-events.ts';
import { SHARES_META } from '../sources/share-tables.ts';
import type { Storage } from '../storage/storage.ts';
import { refused } from './refused.ts';
import { restWhenIdle } from './resting.ts';
import type { Resting } from './resting.ts';
import { startCalculator } from './calculator.ts';
import type { Calculator } from './calculator.ts';
import type { AnalysisStatus } from './status.ts';

export interface AnalysisOptions {
  source: BooksSource;
  storage: Pick<Storage, 'getSetting' | 'getMarketMeta'>;
  dataDir: string;
  /** 伺服器收的大盤指數：拿來認交易日。 */
  indexes(): string[];
  log: Logger;
  timeoutMs?: number | undefined;
  queryMs?: number | undefined;
  /** 多久沒人問就先放掉。 */
  idleMs?: number | undefined;
  /** 多久看一次行情更新了沒。 */
  pollMs?: number | undefined;
}
export interface AnalysisService {
  /** 送給每一台的；null 是沒有帳務、還沒確認是哪個帳戶、刪掉了：裝置清掉畫面。 */
  state(): AnalysisState | null;
  onChange(fn: (state: AnalysisState | null) => void): void;
  /** 回 AnalysisReply 的 JSON 文字，照樣送出去就好。一定會回。 */
  query(revision: unknown, query: unknown): Promise<string>;
  /** 存一次設定；state 換成新的（正在重算）之後才回。 */
  command(command: unknown): Promise<AnalysisCommandResult>;
  commands: Record<string, AdminCommand>;
  close(): Promise<void>;
}

/** 💡 目標 3 秒；過了這麼久還沒算完就放棄。 */
const TIMEOUT_MS = 120_000;
/** 裝置最多等 1 分鐘（apps/web 的 analysis.ts）；一則算這麼久是壞了。 */
const QUERY_MS = 50_000;
const POLL_MS = 60_000;
/** 💡 算好的多久沒人問就先從記憶體放掉，有人問再算一次。 */
const IDLE_MS = 10 * 60_000;
/** 沒算成的，資料都沒變時多久再試一次。 */
const RETRY_MS = 30 * 60_000;
const MEMORY_EVERY_MS = 50;
const BUSY_TIMEOUT_MS = 5_000;
/** 💡 券商的來源代號在畫面上怎麼寫。 */
const BROKERS: Readonly<Record<string, string>> = { sinopac: '永豐' };

/** 裝置送來的指令換成帳務那邊的一次修改；寫法不對是 undefined。 */
function editOf(command: unknown): UserEdit | undefined {
  const c = (typeof command === 'object' && command !== null ? command : {}) as Record<string, unknown>;
  if (c.op !== 'received' && c.op !== 'removeReceived') return checkEdit(c);
  const r = (typeof c.received === 'object' && c.received !== null ? c.received : {}) as Record<string, unknown>;
  if (c.op === 'received' && typeof r.amount !== 'number') return undefined;
  return checkEdit({ op: 'received', account: r.account, instrument: r.instrument, exDay: r.day, amount: c.op === 'received' ? r.amount : null });
}
const same = (a: ArrayBuffer, b: ArrayBuffer): boolean => a === b || Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

type Outcome = { status: AnalysisStatus } | { code: string };

export function createAnalysis(options: AnalysisOptions): AnalysisService {
  const { source, log } = options;
  const listeners = new Set<(state: AnalysisState | null) => void>();
  /** 算好的那一份。 */
  let done: { revision: string; calculator: Resting; through: string; since: string | null; dividends: string | null } | undefined;
  /** 正在算的。 */
  let next: Calculator | undefined;
  let failed = false;
  let closed = false;
  /** 最近一次開始算，用的是哪一份帳務、行情更新到哪。 */
  let from: { bytes: ArrayBuffer; market: string; /** 算的時候清掉了：算好的不能留，就算又有了別的。 */ gone?: true } | undefined;
  let outcome: Outcome | undefined;
  let failedAt = 0;
  let wanted = false;
  let running: Promise<void> | undefined;
  /** 有新的還沒算。 */
  let stale = false;
  /** analysis-status 正在把帳務整份重讀：讀好它自己會算。 */
  let reading: Promise<void> | undefined;
  let sent = 'null';

  const state = (): AnalysisState | null => {
    const view = source.view();
    if (!view || (!view.books && !view.problem)) return null;
    const problem = view.problem ?? (failed ? 'failed' : undefined);
    return {
      revision: done?.revision ?? null, computing: running !== undefined, ...(stale && !running ? { outdated: true } : {}), through: (done?.through ?? null) as TradingDay | null, since: (done?.since ?? null) as TradingDay | null,
      dividendsThrough: (done?.dividends ?? null) as TradingDay | null, ...(problem ? { problem } : {}),
      accounts: (view.books?.accounts ?? []).map((a) => ({ accountRef: a.account, broker: BROKERS[a.source] ?? a.source, at: a.at as Micros | null })), feePlans: view.books?.feePlans ?? [],
    };
  };
  const announce = () => {
    const now = state();
    const text = JSON.stringify(now);
    if (closed || text === sent) return;
    sent = text;
    for (const fn of listeners) fn(now);
  };

  const marketNow = async () => {
    const [prices = null, { through: actions = null }, missing, shares] = await Promise.all([dailyThrough(options.storage), eventsSeen(options.storage), eventsMissing(options.storage), options.storage.getMarketMeta(SHARES_META)]);
    return { sources: { prices, actions, dividends: sharesThrough(shares) ?? null }, missing, key: JSON.stringify([prices, actions, missing, sharesKey(shares)]) };
  };
  /** 換成新的一份（或沒有了）：先讓裝置知道，舊的那邊在等的才回 stale，重查時才拿得到新的 revision。 */
  const replace = (value: typeof done) => {
    const old = done;
    done = value;
    announce();
    void old?.calculator.stop();
  };
  const once = async (): Promise<void> => {
    stale = false;
    const { sources, missing, key } = await marketNow();
    const books = source.view()?.books;
    if (closed || !books) { from = undefined; return; }
    const began = performance.now();
    const mine: NonNullable<typeof from> = from = { bytes: books.bytes, market: key };
    // 等行情的時候又換的，這一份已經是了。
    stale = wanted = false;
    const job = { market: join(options.dataDir, 'market.sqlite'), indexes: options.indexes(), sources, missing, busyTimeoutMs: BUSY_TIMEOUT_MS };
    /** 正在用的那一份（放掉、再算也是它）。 */
    let kept: Resting | undefined;
    const died = (code: string) => { log.warn('analysis.died', { code }); if (!kept || done?.calculator !== kept) return; done = undefined; failed = true; if (from === mine) from = undefined; announce(); };
    const start = () => startCalculator({ ...job, facts: mine.bytes }, { compute: options.timeoutMs ?? TIMEOUT_MS, query: options.queryMs ?? QUERY_MS }, died);
    const keep = (calculator: Calculator, status: AnalysisStatus) => {
      kept = restWhenIdle(calculator, start, options.idleMs ?? IDLE_MS, { dead: died, moved: (fresh, reply) => { log.info('analysis.moved', {}); keep(fresh, reply.status); } });
      replace({ revision: randomUUID(), calculator: kept, through: status.through!, since: status.since ?? null, dividends: status.sources.dividends });
    };
    const calculator = next = start();
    const reply = await calculator.ready;
    next = undefined;
    // 算的時候刪掉了、換了還沒確認的：不留、也不送。
    if (closed || mine.gone) { void calculator.stop(); return; }
    failed = !reply.ok;
    if (!reply.ok) { failedAt = performance.now(); log.warn('analysis.failed', { code: reply.code }); outcome = { code: reply.code }; return; }
    const { status } = reply;
    outcome = { status };
    log.info('analysis.done', { state: status.state, seconds: Math.round((performance.now() - began) / 10) / 100 });
    if (status.state === 'ok') keep(calculator, status); else replace(undefined);
  };
  /** 有人在看：有新的就開始算。上一份還留著的照樣答，不等；沒有、已經放掉的才等新的，不為了答舊的再算一次舊的。 */
  const catchUp = async (): Promise<void> => {
    if (stale && reading) await reading.catch(() => {});
    if (stale) void compute();
    if (!done || done.calculator.resting()) await running;
  };
  /** 叫它算：正在算的話，算完再算一次。 */
  const compute = (): Promise<void> => {
    wanted = true;
    running ??= (async () => {
      try { while (wanted && !closed) { wanted = false; await once(); } } catch (error) { failed = true; failedAt = performance.now(); outcome = { code: 'error' }; log.warn('analysis.failed', { code: error instanceof Error ? error.name : 'unknown' }); } finally { running = undefined; announce(); }
    })();
    announce();
    return running;
  };
  const react = () => {
    if (closed) return;
    const books = source.view()?.books;
    // 刪掉了、不知道是誰的了：馬上清掉。帳務檔一時打不開的，view 裡還有上一份，照樣看得到。
    if (!books) { if (from) from.gone = true; from = undefined; failed = stale = false; if (done) replace(undefined); else announce(); return; }
    // 內容一樣：不重算。換成新的那一份，下次比就是同一個，舊的也不用留。
    if (from && same(from.bytes, books.bytes)) from.bytes = books.bytes; else stale = true;
    announce();
  };
  source.onChange(react);
  const poll = async () => {
    if (closed || running || stale || !source.view()?.books) return;
    const { key } = await marketNow();
    if (running || closed || !source.view()?.books || (from?.market === key && !(failed && performance.now() - failedAt > RETRY_MS))) return;
    stale = true;
    announce();
  };
  const timer = setInterval(() => { void poll().catch(() => { log.warn('analysis.poll-failed'); }); }, options.pollMs ?? POLL_MS);
  timer.unref();

  const status = async (): Promise<AnalysisStatus> => {
    const { sources } = await marketNow();
    const rss = process.memoryUsage.rss;
    const before = rss();
    let most = before;
    const memory = setInterval(() => { most = Math.max(most, rss()); }, MEMORY_EVERY_MS);
    const pauses = monitorEventLoopDelay({ resolution: 10 });
    pauses.enable();
    const started = performance.now();
    const since = () => Math.round((performance.now() - started) / 10) / 100;
    let readSeconds;
    try {
      reading = source.read();
      try { await reading; } finally { reading = undefined; }
      readSeconds = since();
      if (closed) throw new AdminError('伺服器正在停');
      if (!source.view()?.books) return { state: 'noAccounts', sources };
      outcome = undefined;
      await compute();
      most = Math.max(most, rss());
    } finally { clearInterval(memory); pauses.disable(); }
    const got = outcome as Outcome | undefined;
    if (!got) throw new AdminError(closed ? '伺服器正在停' : '帳務剛刪掉或換了');
    if ('code' in got) throw new AdminError(`沒有算成（${got.code}）`);
    // 沒有停頓時還沒有樣本，max 是 0；resolution 本身的 10 毫秒扣掉。
    return { ...got.status, cost: { seconds: since(), readSeconds, memoryMB: Math.round((most - before) / 1024 / 1024), pauseMs: Math.max(0, Math.round(pauses.max / 1e6) - 10) } };
  };
  let asking: Promise<AnalysisStatus> | undefined;
  const saveEdit = async (edit: UserEdit): Promise<AnalysisCommandResult> => {
    try {
      if (edit.op === 'received' && edit.amount !== null) {
        let known: boolean | undefined;
        await catchUp();
        // 剛好換了一份：問新的那一份。
        while (known === undefined && done) known = await done.calculator.hasDividend(edit.account, edit.instrument, edit.exDay);
        if (!known) return { ok: false, code: known === undefined ? 'notReady' : 'unknownDividend' };
      }
      const code = await source.write(edit);
      // 改的人正在看：不等他那一頁來問；正在算舊的，算完接著算。
      if (stale) void compute();
      return code === 'ok' ? { ok: true } : { ok: false, code };
    } catch (error) {
      log.warn('analysis.command-failed', { name: error instanceof Error ? error.name : 'unknown' });
      return { ok: false, code: 'internal' };
    }
  };
  /** 上一件：一件一件照到的先後存，後到的才會算數。 */
  let saving: Promise<unknown> = Promise.resolve();

  return {
    state,
    onChange(fn) { listeners.add(fn); },
    async query(revision, query) {
      await catchUp();
      if (!done) return refused('notReady');
      if (revision !== done.revision) return refused('stale');
      const reply = await done.calculator.query(query);
      if (reply === refused('failed')) log.warn('analysis.query-failed');
      return reply;
    },
    async command(command) {
      const edit = editOf(command);
      if (!edit) return { ok: false, code: 'badCommand' };
      const mine = saving.then(() => saveEdit(edit));
      saving = mine;
      return mine;
    },
    commands: { 'analysis-status': () => (asking ??= status().finally(() => { asking = undefined; })) },
    async close() {
      closed = true;
      clearInterval(timer);
      const last = done;
      done = undefined;
      await Promise.all([next?.stop(), last?.calculator.stop()]);
      await running;
      await asking?.catch(() => {});
    },
  };
}
