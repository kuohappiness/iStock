// 美股（真的規則 modules/market-us）在核心裡跑的測試工具，給 us-market.test.ts 與 us-alerts.test.ts 用：台股用模擬行情的 SIM 一起跑。
// 時刻寫美東的，換成 two-markets.ts 用的台北時刻；2026-12 是冬令，台北＝美東＋13 小時。行情是自編的，價格是 4 位小數的整數。
import type { TestContext } from 'node:test';
import { localTextToMicros, microsToLocalText } from '@istock/model';
import type { Bar, HistoryBarRequest, Trade } from '@istock/sdk';
import { startTwo, trade, TW } from './two-markets.ts';

export { TW };
export const US = 'US:SPY';
export const at = (text: string) => localTextToMicros(text, 'US');
/** 美東時刻換成測試工具用的台北時刻。 */
export const ny = (text: string) => microsToLocalText(at(text), 'SIM').slice(0, 23);
export const et = (ts: number) => microsToLocalText(ts, 'US').slice(5, 16);
export const usd = (dollars: number) => Math.round(dollars * 10_000);
export const deal = (text: string, dollars: number, extra: Partial<Trade> = {}): Trade => ({ ...trade(US, ny(text), usd(dollars)), ts: at(text), ...extra });
const NEVER = 10 ** 15;

export type Harness = Awaited<ReturnType<typeof startUs>>;
/** 來源的清單有美股、沒有它今天的參考價（還沒換），快照不回美股、歷史 K 是空的；要別的在 setup 改。jump：時鐘可以一次跳很久，不算睡著。 */
export const startUs = async (t: TestContext, text: string, options: Parameters<typeof startTwo>[2] & { jump?: boolean; listed?: boolean } = {}) => {
  const { jump = true, listed: _listed, ...rest } = options;
  const h = await startTwo(t, ny(text), {
    night: US, ...rest, core: { ...(jump ? { sleepGapMicros: NEVER } : {}), ...rest.core },
    setup(s) { s.snapshot = (id) => (id === US ? undefined : {}); s.history = () => []; s.reference = (id) => (id === US ? usd(600) : undefined); rest.setup?.(s); },
  });
  // 已經在自選股裡：商品資料與參考價開機時就查好（清單留在伺服器，沒有人要的不查）
  if (options.listed !== false) { h.core.setDemand('d2', 'watchlist', [US]); await h.tick(); await h.until(() => h.core.instrumentList().some((i) => i.instrument === US) || h.source.listFails); await h.settle(); }
  const pushed: string[] = [];
  await h.core.alerts.start(async (payload, _until, onDevice, target) => {
    if (target?.except?.includes('d1')) return { sent: false, devices: [] };
    pushed.push(`${payload.title}｜${payload.body}`);
    onDevice?.({ deviceId: 'd1', sent: true });
    return { sent: true, devices: [{ deviceId: 'd1', sent: true }] };
  });
  return {
    ...h, pushed,
    /** 時鐘到那一刻，走一個 tick。 */
    go: (when: string) => h.tick(ny(when)),
    /** 半分鐘半分鐘走到（不算睡著）。 */
    walkTo: (when: string) => h.walk(ny(when)),
    after: (seconds: number) => h.walk(microsToLocalText(h.now() + seconds * 1_000_000, 'SIM')),
    /** 時鐘到那一刻才收到的一筆成交（ts 不同的另外給）。 */
    async deal(text: string, dollars: number, extra: Partial<Trade> = {}) { h.set(ny(text)); h.send(deal(text, dollars, extra)); await h.tick(); },
    snap: () => { const s = h.core.snapshots.get(US); return s && { day: s.tradingDay, ref: s.referencePrice, last: s.last, regular: s.regularLast, open: s.open, high: s.high, low: s.low, volume: s.volume }; },
    async done() { for (let i = 0; i < 3; i++) { await h.core.alerts.idle(); await h.settle(); } },
    alertsNow: () => h.core.alerts.list().map((a) => [a.id, a.side, a.enabled, a.level]),
    events: async () => (await h.core.alerts.events()).map((e) => [e.kind, e.alertId, e.tradingDay, e.via, e.gapFrom && et(e.gapFrom), e.gapTo && et(e.gapTo)]).reverse(),
  };
};
export const usDay = (h: Harness) => h.core.status().markets!.us!.tradingDay;
export const minute = (text: string, dollars: number, high = dollars, low = dollars): Bar => ({ type: 'bar', v: 0, instrument: US, source: 'fake', ts: at(text), interval: '1m', start: at(text), tradingDay: text.slice(0, 10), open: usd(dollars), high: usd(high), low: usd(low), close: usd(dollars), volume: 1, final: true });
export const history = (...bars: Bar[]) => ({ instrument }: HistoryBarRequest) => (instrument === US ? bars : []);
export async function daily(h: Harness) {
  await h.core.rolled();
  await h.storage.flush();
  const read = await h.storage.readBars({ instrument: US, interval: '1d', from: at('2026-11-01T00:00:00'), to: at('2027-02-01T00:00:00') });
  return read.bars.map((b) => [b.tradingDay, b.open, b.high, b.low, b.close].map((v) => (typeof v === 'number' ? v / 10_000 : v)));
}
export const minutes = (h: Harness) => h.core.bars.bars(US).map((b) => [et(b.start), b.close / 10_000]);
