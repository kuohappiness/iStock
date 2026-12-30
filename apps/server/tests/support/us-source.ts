// 假的 shioaji 的美股那一半（fake.us）：清單、商品資料、快照、歷史 K、訂閱。格式照官方文件；價格、量都是自編的。
import { UsStatus } from './fake-shioaji.ts';

const EXCHANGES: Record<string, string> = { SPY: 'NYSE', 'BRK.A': 'NYSE', FAKE: 'NASDAQ' };

/** 自編的美股來源：每一檔昨收 600、現在 602。測試改 us 的欄位換掉回應。 */
export function usSource(now: () => number) {
  const subscribed: string[] = [];
  const us = {
    codes: Object.keys(EXCHANGES), session: 'Regular', reference: 600 as number | null, reference_date: '2026-12-01' as string | null, suspended: false,
    status: {} as Record<string, number>, info: {} as Record<string, unknown>, snapshot: {} as object, kbars: {} as object,
    /** 每一種查詢收到的內文（或網址參數）。 */
    asked: { list: [] as Record<string, unknown>[], info: [] as [string, Record<string, unknown>][], snapshots: [] as Record<string, unknown>[], kbars: [] as Record<string, unknown>[], subscribe: [] as Record<string, unknown>[] },
    subscribed, subscribeStatus: undefined as number | undefined,
    /** 訂到一檔、還沒回之前；給了 Promise 就等它好了才回。 */
    onSubscribe: undefined as (() => Promise<void> | undefined) | undefined,
    /** 商品資料同時有幾個在查：最多的時候。設 hold 就先不回，等到 8 個都在等、再過 50 毫秒（超過 8 個的話多的也會到）才一起放行，電腦忙的時候也一樣。 */
    hold: undefined as (() => void)[] | undefined, largest: 0, running: 0,
  };
  const one = (code: string): unknown => {
    if (code in us.info) return us.info[code];
    if (!us.codes.includes(code)) return undefined;
    return { code, exchange: EXCHANGES[code] ?? 'NYSE', region: 'US', security_type: 'STK', name: `Fake ${code} Inc`, short_name: `FAKE ${code}`, instrument_type: code === 'SPY' ? 'ETF' : 'CS', reference: us.reference, reference_date: us.reference_date, trading_suspended: us.suspended };
  };
  const answer = (path: string, request: Record<string, unknown>): unknown => {
    const kind = path.split('/').at(-1)!;
    if (us.status[kind]) { (us.asked[kind as 'list'] ?? []).push(request as never); return new UsStatus(us.status[kind]); }
    const info = /contracts\/(.+)\/info$/.exec(path);
    if (info) {
      const code = decodeURIComponent(info[1]!);
      us.asked.info.push([code, request]);
      us.largest = Math.max(us.largest, ++us.running);
      const { hold } = us;
      if (hold?.length === 7) setTimeout(() => { us.hold = undefined; for (const go of hold) go(); }, 50);
      return new Promise<void>((go) => { if (hold) hold.push(go); else go(); }).then(() => { us.running--; return one(code); });
    }
    if (kind === 'contracts') {
      us.asked.list.push(request);
      const page = Number(request.page);
      const size = Number(request.page_size);
      return { contracts: us.codes.slice((page - 1) * size, page * size).map((code) => ({ code, exchange: EXCHANGES[code] ?? 'NYSE', region: 'US', security_type: 'STK' })), total: us.codes.length };
    }
    if (kind === 'snapshots') {
      us.asked.snapshots.push(request);
      return (request.contracts as { code: string }[]).map(({ code }) => ({
        region: 'US', security_type: 'STK', ts: now() * 1000, trade_date: '2026-12-02', session: us.session, code, open: 598, high: 603, low: 597, close: 602, change_price: 2, total_volume: 1000, total_amount: 601000,
        buy_price: 601.9, buy_volume: 200, sell_price: 602.1, sell_volume: 100, ext_close: null, ...us.snapshot,
      }));
    }
    if (kind === 'kbars') { us.asked.kbars.push(request); return us.kbars; }
    if (kind === 'subscribe' || kind === 'unsubscribe') {
      us.asked.subscribe.push(request);
      if (us.subscribeStatus && kind === 'subscribe') return new UsStatus(us.subscribeStatus);
      const key = `${String(request.code)}|${String(request.quote_type)}`;
      if (kind === 'subscribe') subscribed.push(key); else subscribed.splice(subscribed.indexOf(key), 1);
      const wait = kind === 'subscribe' && us.onSubscribe?.();
      return wait ? wait.then(() => ({ success: true })) : { success: true };
    }
    return undefined;
  };
  return { us, answer };
}
