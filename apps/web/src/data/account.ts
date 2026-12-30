// 帳務的入口（docs/tasks/accounting.md 第 3 段 3a 第 7 點）：伺服器送來的庫存只在這裡，只放在記憶體；損益隨價格跳動在這裡算好，模組拿現成的。
// 資料中心（每個模組都拿得到的 data）沒有帳務：庫存一到就交給這裡，只有說明書寫了 account.read 的模組，主程式才從 accountFor 給它一份入口。
import { holdingTotal, holdingValue } from '@istock/sdk';
import { createAnalysis } from './analysis.ts';
import type { AnalysisMessage } from './analysis.ts';
import type { AccountAccess, AccountView, ConnectionState, DeviceMessage, HoldingQuote, HoldingsState, InstrumentId, PrivacyAccess } from '@istock/sdk';

/** 資料中心給這裡用的。 */
export interface AccountSource {
  /** 庫存交給誰（只能登記一次，之後的登記會丟錯：別的程式搶不走）；回傳送訊息給伺服器的函式。 */
  takeHoldings(listener: (state: HoldingsState | null) => void): (message: DeviceMessage) => boolean;
  /** 交易分析的訊息交給誰（analysis.ts），也只能登記一次；回傳送訊息的函式。 */
  takeAnalysis(listener: (message: AnalysisMessage) => void): (message: DeviceMessage) => boolean;
  onConnection(fn: (state: ConnectionState) => void): () => void;
  /** 算損益用的報價：真的成交價，不用試撮價。 */
  tradedQuote(id: InstrumentId): HoldingQuote | undefined;
  watch(ids: readonly InstrumentId[], fn: () => void): () => void;
}
export interface AccountHub {
  /** 這個模組的帳務入口；說明書沒寫 account.read 的是 undefined。 */
  accountFor(module: string): AccountAccess | undefined;
  /** 這台伺服器有帳務嗎：沒有的不出現遮住金額的圖示與設定。 */
  available(): boolean;
  onAvailable(listener: () => void): () => void;
}

/** 說明書的 permissions 寫了 account.read 的那幾個模組；沒有這一份說明書的也不算。 */
export function accountReaders(manifests: readonly { id: string; permissions?: readonly string[] }[]): (module: string) => boolean {
  const allowed = new Set(manifests.filter((m) => (m.permissions ?? []).includes('account.read')).map((m) => m.id));
  return (module) => allowed.has(module);
}

export function createAccountHub(source: AccountSource, allowed: (module: string) => boolean, privacy: PrivacyAccess): AccountHub {
  let state: HoldingsState | null = null;
  let view: AccountView | null | undefined = null;
  let unwatch = () => {};
  const listeners = new Set<() => void>();
  const availability = new Set<() => void>();
  const notify = (fns: Iterable<() => void>) => { for (const fn of fns) try { fn(); } catch (error) { console.error('帳務的通知丟錯', error instanceof Error ? error.name : ''); } };
  const changed = () => {
    view = undefined;
    notify([...listeners]);
  };
  const analysis = createAnalysis((message) => sendAnalysis(message), notify);
  const sendAnalysis = source.takeAnalysis((message) => analysis.receive(message));
  source.onConnection((s) => { if (s.device !== 'open') analysis.disconnected(); });
  const send = source.takeHoldings((next) => {
    const flipped = (state === null) !== (next === null);
    state = next;
    unwatch();
    const ids = [...new Set((next?.positions ?? []).flatMap((p) => (p.instrument === null ? [] : [p.instrument])))];
    unwatch = ids.length ? source.watch(ids, changed) : () => {};
    changed();
    if (flipped) for (const fn of [...availability]) fn();
  });
  const compute = (): AccountView | null => {
    if (!state) return null;
    const { positions, ...rest } = state;
    const rows = positions.map((position) => ({ position, value: holdingValue(position, position.instrument === null ? undefined : source.tradedQuote(position.instrument)) }));
    const total = holdingTotal(rows);
    return { ...rest, rows, ...(total ? { total } : {}) };
  };
  // 每個模組一份：各自取消登記，也改不到別人的。
  const access = (): AccountAccess => ({
    view: () => (view === undefined ? (view = compute()) : view),
    onChange(listener) { const fn = () => listener(); listeners.add(fn); return () => { listeners.delete(fn); }; },
    refresh: () => { send({ type: 'holdings.refresh' }); },
    cancelRefresh: () => { send({ type: 'holdings.cancel' }); },
    // 只給看：模組打不開遮住的金額
    privacy: { masked: () => privacy.masked(), onChange: (listener) => privacy.onChange(listener) },
    analysis: { state: () => analysis.state(), onChange: (listener) => analysis.onChange(listener), query: (kind, ask) => analysis.query(kind, ask), command: (command) => analysis.command(command) },
  });
  return {
    accountFor: (module) => (allowed(module) ? access() : undefined),
    available: () => state !== null,
    onAvailable(listener) { availability.add(listener); return () => { availability.delete(listener); }; },
  };
}
