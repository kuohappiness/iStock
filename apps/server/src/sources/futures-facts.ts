// 台指期第 3 段：futures-probe 順便核對轉接器照文件寫、還沒看過的幾件事（docs/tasks/taifex-futures.md 第 3 段）。
// 只回「一樣／不一樣」、天數與筆數；價格、量一律不回，也不寫進 log。
import { futuresReference, wireTime } from '@istock/adapter-sinopac';
import type { ShioajiClient } from '@istock/adapter-sinopac';
import type { MarketDays, Micros } from '@istock/model';
import type { SseEvent } from './probe-kit.ts';

export type Same = 'same' | 'different' | 'unknown';
export interface FuturesFacts {
  /** 商品資料的參考價：和快照（成交價減漲跌）、和推播反推的一不一樣；商品資料的日期離今天幾天。 */
  reference: { snapshot: Same; ticks: Same; updatedDaysAgo: number | null; snapshotDay: 'today' | 'earlier' | 'unknown' };
  /** 快照的累計量：today 是夜盤加日盤，session 是只算現在這一段。 */
  volume: 'today' | 'session' | 'other' | 'unknown';
  /** 歷史 K 的成交金額：points 是「價格 × 口」，ntd 是另外乘了 200。 */
  amount: 'points' | 'ntd' | 'other' | 'unknown';
  /** 推播的成交：幾筆、幾筆試撮、時間比現在早或晚一分鐘以上的各幾筆、不在盤中的幾筆。 */
  ticks: { count: number; trial: number; ahead: number; behind: number; offSession: number };
}

const SKEW = 60_000_000;
const near = (a: number, b: number) => b > 0 && Math.abs(a - b) <= b * 0.02;
const same = (a: number | undefined, b: number | undefined): Same => (a === undefined || b === undefined ? 'unknown' : a === b ? 'same' : 'different');
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const column = (k: unknown, name: string): unknown[] => { const v = (k as Record<string, unknown> | null)?.[name]; return Array.isArray(v) ? v : []; };

/** 試讀期間收到的期貨成交。 */
export function createTickFacts(days: MarketDays, now: () => Micros) {
  const ticks = { count: 0, trial: 0, ahead: 0, behind: 0, offSession: 0 };
  let reference: number | undefined;
  return {
    ticks,
    get reference() { return reference; },
    add(event: SseEvent) {
      if (event.event !== 'tick_fop') return;
      const t = JSON.parse(event.data) as { date?: unknown; time?: unknown; close?: string; price_chg?: string; chg_type?: number; simtrade?: unknown };
      const ts = typeof t.date === 'string' && typeof t.time === 'string' ? wireTime(`${t.date} ${t.time}`) : undefined;
      ticks.count++;
      if (t.simtrade === true) ticks.trial++;
      if (ts === undefined) return;
      if (ts > now() + SKEW) ticks.ahead++;
      if (ts < now() - SKEW) ticks.behind++;
      if (t.simtrade === true) return;
      if (!days.at(ts)) ticks.offSession++;
      else reference = futuresReference(t.close, t.price_chg, t.chg_type) ?? reference;
    },
  };
}

export async function futuresFacts(client: Pick<ShioajiClient, 'get' | 'post'>, code: string, month: string | null, days: MarketDays, now: Micros, seen: ReturnType<typeof createTickFacts>): Promise<FuturesFacts> {
  const contract = { security_type: 'FUT', exchange: 'TAIFEX', region: 'TW', code, ...(month && month !== 'other' ? { target_code: month } : {}) };
  const info = await client.get<Record<string, unknown>>(`/api/v1/data/contracts/${code}/info`, { security_type: 'FUT', region: 'TW', exchange: 'TAIFEX' });
  const rows = await client.post<unknown>('/api/v1/data/snapshots', { contracts: [contract] });
  const today = days.current(now);
  const sessions = days.sessions(today);
  const kbars = await client.post<unknown>('/api/v1/data/kbars', { contract, start: sessions[0]!.opensOn, end: today });

  const listed = info.ok ? num(info.value?.reference) : undefined;
  const updated = info.ok && typeof info.value?.update_date === 'string' ? Date.parse(`${info.value.update_date.slice(0, 10).replaceAll('/', '-')}T00:00:00Z`) : NaN;
  const calendarDay = Date.parse(`${new Date(now / 1000 + 8 * 3_600_000).toISOString().slice(0, 10)}T00:00:00Z`);
  const row = rows.ok && Array.isArray(rows.value) ? rows.value[0] as { datetime?: unknown; close?: number; change_price?: number; total_volume?: unknown } | undefined : undefined;
  const at = typeof row?.datetime === 'string' ? wireTime(row.datetime) : undefined;

  // 今天每一段的量，和成交金額與「價格 × 口」的倍數
  const bySession = sessions.map(() => 0);
  let points = 0;
  let amount = 0;
  if (kbars.ok) {
    const [datetime, close, volume, amounts] = ['datetime', 'Close', 'Volume', 'Amount'].map((name) => column(kbars.value, name));
    datetime!.forEach((text, i) => {
      const end = typeof text === 'string' ? wireTime(text) : undefined;
      const v = num(volume![i]);
      if (end === undefined || v === undefined) return;
      const which = sessions.findIndex((s) => end > s.start && end <= s.lateEnd);
      if (which >= 0) bySession[which]! += v;
      points += (num(close![i]) ?? 0) * v;
      amount += num(amounts![i]) ?? 0;
    });
  }
  const total = num(row?.total_volume);
  const current = at === undefined ? -1 : sessions.findIndex((s) => at >= s.start && at <= s.lateEnd);
  // 只有第一段時（夜盤）兩種算法一樣，分不出來。
  const volume = current < 1 || total === undefined || !bySession[current] ? 'unknown'
    : near(total, bySession.slice(0, current + 1).reduce((a, b) => a + b, 0)) ? 'today' : near(total, bySession[current]!) ? 'session' : 'other';
  return {
    reference: {
      snapshot: same(listed, futuresReference(row?.close, row?.change_price)), ticks: same(listed, seen.reference),
      updatedDaysAgo: Number.isNaN(updated) ? null : Math.round((calendarDay - updated) / 86_400_000),
      snapshotDay: at === undefined ? 'unknown' : days.tradingDayOf(at) === today ? 'today' : 'earlier',
    },
    volume,
    amount: !(points > 0) || !(amount > 0) ? 'unknown' : near(amount, points) ? 'points' : near(amount, points * 200) ? 'ntd' : 'other',
    ticks: { ...seen.ticks },
  };
}
