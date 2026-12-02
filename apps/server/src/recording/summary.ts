// recording-summary（docs/tasks/skeleton.md 第 8 段「交易日要做的事」第 1 點）：在服務的帳號下讀錄下來的 `shioaji` 推播，
// 只回草案第 7 節要的結論，不回代號與價格：
// - 每種事件的筆數；每個欄位出現過的型別（陣列寫成 array<元素的型別>）。
// - 列在 ENUM_FIELDS 的欄位出現過哪些值與次數（例如 tick_type）；其他欄位不回值。
// - 量的單位：量的欄位是 1000 的倍數的比例、是 0 的比例（整股是張還是股）。
// - 時間：date＋time 當成不帶時區的時間，和收到的時間差幾小時（推論時區）、time 的小數位數各有幾筆；
//   照台北時間算的延遲（收到 − 來源的時間）的中位數與 p95。
// 錄下來的每一行是 {"r": 收到的 epoch 微秒, "e": 事件名稱, "d": 原樣的 data 文字}。
import { localTextToMicros } from '@istock/sdk';

/** 會回值的欄位：只有狀態與種類，沒有代號、價格與量。 */
export const ENUM_FIELDS = new Set(['tick_type', 'simtrade', 'intraday_odd', 'suspend', 'exchange', 'security_type', 'quote_type', 'chg_type', 'change_type', 'type']);
const VOLUME_FIELDS = new Set(['volume', 'total_volume', 'bid_volume', 'ask_volume', 'diff_bid_vol', 'diff_ask_vol']);
/** 值長得像代號、價格的不回（ENUM 的欄位也要過這一關）。 */
const SAFE_VALUE = /^(true|false|null|-?\d{1,2}|[A-Za-z_]{1,12})$/;

export interface EventSummary {
  count: number;
  /** 欄位 → 型別 → 筆數 */
  fields: Record<string, Record<string, number>>;
  /** 欄位 → 值 → 筆數（只有 ENUM_FIELDS，值不像代號、價格的） */
  values: Record<string, Record<string, number>>;
  /** 欄位 → 1000 的倍數的比例、0 的比例、看了幾個數 */
  volume: Record<string, { thousands: number; zero: number; n: number }>;
  time?: {
    /** 把 date＋time 當成 UTC 的時間 − 收到的時間，四捨五入到 0.25 小時（台北時間是 8）：小時數 → 筆數 */
    offsetHours: Record<string, number>;
    /** time 的小數位數 → 筆數 */
    fractionDigits: Record<string, number>;
    /** 照台北時間算的延遲（毫秒） */
    latencyMs: { median: number; p95: number; n: number } | null;
  };
}

export interface RecordingSummary {
  lines: number;
  /** 看不懂的行數 */
  bad: number;
  first: number | null;
  last: number | null;
  events: Record<string, EventSummary>;
}

const typeOf = (v: unknown): string => {
  if (v === null) return 'null';
  if (Array.isArray(v)) return `array<${[...new Set(v.map(typeOf))].sort().join('|') || '空的'}>`;
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
};

const bump = (map: Record<string, number>, key: string) => { map[key] = (map[key] ?? 0) + 1; };

const quantile = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]!;

export function summarizeRecording(lines: Iterable<string>): RecordingSummary {
  const out: RecordingSummary = { lines: 0, bad: 0, first: null, last: null, events: {} };
  const latencies = new Map<string, number[]>();
  const volumeCounts = new Map<string, Map<string, { thousands: number; zero: number; n: number }>>();
  for (const line of lines) {
    if (!line.trim()) continue;
    out.lines++;
    let rec: { r?: unknown; e?: unknown; d?: unknown };
    let data: unknown;
    try { rec = JSON.parse(line) as typeof rec; data = JSON.parse(String(rec.d)); } catch { out.bad++; continue; }
    if (typeof rec.r !== 'number' || typeof rec.e !== 'string' || typeof data !== 'object' || data === null || Array.isArray(data)) { out.bad++; continue; }
    const event = /^[\w.-]{1,40}$/.test(rec.e) ? rec.e : '（名稱看不懂）';
    out.first ??= rec.r;
    out.last = rec.r;
    const summary = (out.events[event] ??= { count: 0, fields: {}, values: {}, volume: {} });
    summary.count++;
    const record = data as Record<string, unknown>;
    for (const [field, value] of Object.entries(record)) {
      const name = /^[\w.-]{1,40}$/.test(field) ? field : '（名稱看不懂）';
      bump((summary.fields[name] ??= {}), typeOf(value));
      if (ENUM_FIELDS.has(name)) {
        const text = String(value);
        bump((summary.values[name] ??= {}), SAFE_VALUE.test(text) ? text : '（其他）');
      }
      if (VOLUME_FIELDS.has(name)) {
        const nums = (Array.isArray(value) ? value : [value]).map(Number).filter((n) => Number.isFinite(n));
        const byField = volumeCounts.get(event) ?? new Map();
        volumeCounts.set(event, byField);
        const c = byField.get(name) ?? { thousands: 0, zero: 0, n: 0 };
        byField.set(name, c);
        for (const n of nums) { c.n++; if (n === 0) c.zero++; else if (n % 1000 === 0) c.thousands++; }
      }
    }
    if (typeof record.date === 'string' && typeof record.time === 'string') {
      const time = (summary.time ??= { offsetHours: {}, fractionDigits: {}, latencyMs: null });
      const text = `${record.date.replaceAll('/', '-')}T${record.time}`;
      const asUtc = Date.parse(`${text.replace(/(\.\d{3})\d+$/, '$1')}Z`);
      if (Number.isFinite(asUtc)) bump(time.offsetHours, String(Math.round(((asUtc - rec.r / 1000) / 3_600_000) * 4) / 4));
      bump(time.fractionDigits, String(/\.(\d+)$/.exec(record.time)?.[1]?.length ?? 0));
      try {
        const ts = localTextToMicros(`${record.date.replaceAll('/', '-')} ${record.time}`, 'TWSE');
        const list = latencies.get(event) ?? [];
        latencies.set(event, list);
        list.push((rec.r - ts) / 1000);
      } catch { /* 格式不對：小數位數那一欄看得出來 */ }
    }
  }
  for (const [event, list] of latencies) {
    const t = out.events[event]?.time;
    if (!t || !list.length) continue;
    list.sort((a, b) => a - b);
    t.latencyMs = { median: quantile(list, 0.5), p95: quantile(list, 0.95), n: list.length };
  }
  for (const [event, byField] of volumeCounts) {
    const s = out.events[event]!;
    for (const [field, c] of byField) s.volume[field] = { thousands: c.n ? c.thousands / c.n : 0, zero: c.n ? c.zero / c.n : 0, n: c.n };
  }
  return out;
}
