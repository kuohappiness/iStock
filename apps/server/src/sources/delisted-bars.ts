// 補下市、下櫃股票的日 K（docs/tasks/twse-tpex-adapter.md 3.12）：以前抓過的那幾天，那時還不認得它們，晚上再看一次。
// 每天的官方資料（exchange.ts）永遠先做；這裡一次只問一天、全市場，不帶代號，停在哪天都接得下去。
import { backfillDaily, refetchDays } from '@istock/adapter-twse-tpex';
import type { DailyCounts, SiteClient } from '@istock/adapter-twse-tpex';
import type { Instrument } from '@istock/sdk';
import { addDays, localParts, weekday } from '@istock/sdk';
import type { Storage } from '../storage/storage.ts';
import { asInstrument, delistedOn } from './delisted.ts';
import type { DelistedList } from './delisted.ts';

const SETTING = 'exchange.delistedDays';
const SAVE_EVERY = 20;
const RETRY_MICROS = 3_600_000_000;
const WAIT_DAYS = 30;
type Lookup = Parameters<typeof backfillDaily>[0]['instrumentOn'];
type Venue = 'TWSE' | 'TPEX';
type Days = Partial<Record<Venue, string[]>>;

/** 那一天的代號是哪一檔：現在買賣得到的先認，其餘的照下市清單（那天還沒下市的才算）。 */
export function instrumentsOn(instruments: readonly Instrument[], gone: DelistedList | undefined, only: 'all' | 'gone' = 'all'): Lookup {
  const now = new Map(instruments.map((i) => [i.instrument as string, i]));
  const past = new Map<string, Instrument>();
  return (venue, code, day) => {
    const key = `${venue}:${code}`;
    const listed = now.get(key);
    if (listed) return only === 'all' ? listed : undefined;
    if (!delistedOn(gone, venue, code, day)) return undefined;
    let inst = past.get(key);
    if (!inst) past.set(key, (inst = asInstrument(venue, code)));
    return inst;
  };
}

/** 平日 08:00～18:00（盤中、收盤後的整理）與 20:00～21:30（收帳務）不跑。 */
export function quiet(now: number): boolean {
  const t = localParts(now, 'TWSE');
  const minute = t.microsOfDay / 60_000_000;
  const day = weekday(t.day);
  return day === 0 || day === 6 || minute < 8 * 60 || (minute >= 18 * 60 && minute < 20 * 60) || minute >= 21 * 60 + 30;
}

export interface DelistedBarsOptions {
  storage: Pick<Storage, 'getSetting' | 'setSetting' | 'importDailyBars'>;
  client: () => SiteClient;
  now: () => number;
  instruments: () => readonly Instrument[];
  list: () => DelistedList | undefined;
  /** 官方的日 K 抓過哪幾天。 */
  fetched: () => Promise<Days>;
  /** 每天的官方資料要跑了：讓給它。 */
  busy: () => boolean;
  log: { info(event: string, data?: Record<string, unknown>): void; warn(event: string, data?: Record<string, unknown>): void };
}

export function delistedBars(options: DelistedBarsOptions) {
  let stopping = false;
  const halted = () => stopping || options.busy() || !quiet(options.now());
  /** 最近的先不看：官方的清單可能晚幾天才列出剛下市的，那幾天滿了再看一次就不會漏。 */
  const settled = () => addDays(localParts(options.now(), 'TWSE').day, -WAIT_DAYS);
  const load = async (): Promise<Days> => {
    const text = (await options.storage.getSetting(SETTING)) ?? '{}';
    try { return JSON.parse(text) as Days; } catch { return {}; /* 壞了：從頭再看一次 */ }
  };
  /** 還沒看的，新的在前。 */
  const left = async (venue: Venue): Promise<string[]> => {
    const [all, seen] = await Promise.all([options.fetched(), load()]);
    const [done, last] = [new Set(seen[venue]), settled()];
    return (all[venue] ?? []).filter((day) => day <= last && !done.has(day)).sort().reverse();
  };
  /** 記下看過的；排隊寫，每次都照存著的加，不蓋掉別人剛記的。 */
  let saving: Promise<void> = Promise.resolve();
  const seen = (venue: Venue, days: readonly string[]): Promise<void> => (saving = saving.catch(() => undefined).then(async () => {
    const last = settled();
    const fresh = days.filter((day) => day <= last);
    const saved = await load();
    saved[venue] = [...new Set([...(saved[venue] ?? []), ...fresh])];
    await options.storage.setSetting(SETTING, JSON.stringify(saved));
  }));

  /** 兩個網站各補各的：一個被擋、出錯，另一個不受影響。 */
  const site = (venue: Venue) => {
    let current: Promise<void> | undefined;
    let retryAt = 0;
    let counts: DailyCounts | undefined;
    const run = async () => {
      const gone = options.list();
      if (!gone || halted()) return;
      const days = await left(venue);
      if (!days.length) return;
      let fresh: string[] = [];
      const save = async () => { const now = fresh; fresh = []; await seen(venue, now); };
      try {
        counts = await refetchDays({
          client: options.client(), sink: options.storage, instrumentOn: instrumentsOn(options.instruments(), gone, 'gone'), venue, days, shouldStop: halted,
          onDay: async (day) => { if (fresh.push(day) >= SAVE_EVERY) await save(); },
        });
        if (counts.stopped[venue]) retryAt = options.now() + RETRY_MICROS;
        options.log.info('exchange.delisted-bars', { venue, ...counts });
      } finally { await save(); }
    };
    return {
      tick(): void {
        if (current || options.now() < retryAt) return;
        current = run().catch((error: unknown) => { retryAt = options.now() + RETRY_MICROS; options.log.warn('exchange.delisted-bars-failed', { venue, kind: error instanceof Error ? error.name : 'unknown' }); })
          .finally(() => { current = undefined; });
      },
      stopped: () => current,
      status: async () => ({ running: !!current, left: (await left(venue)).length, days: counts?.days ?? 0, bars: counts?.bars ?? 0, stopped: counts?.stopped[venue] ?? null }),
    };
  };
  const sites = { TWSE: site('TWSE'), TPEX: site('TPEX') };

  return {
    /** 閒著、時間也可以就接著補；一直補到做完、該讓開或網站不給。 */
    tick(): void { sites.TWSE.tick(); sites.TPEX.tick(); },
    /** 每天的官方資料剛抓的那幾天：連下市的一起收了，不用再看。 */
    seen,
    async stop(): Promise<void> { stopping = true; await Promise.all([sites.TWSE.stopped(), sites.TPEX.stopped()]); },
    async status(): Promise<Record<Venue, { running: boolean; left: number; days: number; bars: number; stopped: string | null }>> { return { TWSE: await sites.TWSE.status(), TPEX: await sites.TPEX.status() }; },
  };
}
