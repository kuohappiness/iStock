// 模擬行情的歷史 K 線（docs/tasks/skeleton.md 第 5 段的瀏覽器測試、第 7 段的量測用）：把模擬行情算出來的日 K、1 分 K 與除權息事件
// 寫進資料夾的 market.sqlite，伺服器啟動前先跑。只寫模擬行情（SIM:）的資料；真的來源的歷史由轉接器回補（backlog 的回補 30 天）。
// 模擬行情的歷史從 2024-01-01 開始；一檔一天的 K 線要照逐筆算一次（約 7 毫秒），所以只寫指定的那幾檔。
//
// 用法：node apps/server/src/sim-seed.ts --data-dir <資料夾> --ids SIM:A001,SIM:A002 --from 2025-06-01 --to 2026-11-30
//       [--minute-days 10] [--seed 1] [--instruments 2000]
// --to 是最後一個寫進去的日子（通常是伺服器開始那一天的前一天）；1 分 K 只寫最後 --minute-days 個交易日。
import './markets.ts';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isTradingDayText, mergeBars } from '@istock/model';
import type { Bar, InstrumentId } from '@istock/model';
import { createMarket, DEFAULT_CONFIG } from '@istock/adapter-sim';
import { currentPlatform } from './platform/index.ts';
import { prepareDataDir } from './storage/data-dir.ts';
import { openStorage } from './storage/storage.ts';
import type { BarRow } from './storage/market-db.ts';

const USAGE = '用法：node apps/server/src/sim-seed.ts --data-dir <資料夾> --ids SIM:A001,… --from YYYY-MM-DD --to YYYY-MM-DD [--minute-days 10] [--seed 1] [--instruments 2000]';

export interface SeedOptions {
  dir: string;
  ids: readonly InstrumentId[];
  from: string;
  to: string;
  minuteDays: number;
  seed: number;
  instruments: number;
  /** 暫停交易的日子（電腦版第 5 段的測試：一檔中間停 3 天）：代號 → 那幾天不寫日 K 與 1 分 K。 */
  halts?: Readonly<Record<InstrumentId, readonly string[]>>;
}

/** 寫進去，回傳日 K、1 分 K 與事件各幾筆。 */
export async function seed(options: SeedOptions): Promise<{ daily: number; minute: number; actions: number }> {
  const market = createMarket({ ...DEFAULT_CONFIG, seed: options.seed, instruments: options.instruments, corporateActions: true });
  const storage = await openStorage({ dir: options.dir });
  const counts = { daily: 0, minute: 0, actions: 0 };
  try {
    const days: string[] = [];
    for (let ordinal = 0; ; ordinal++) {
      const day = market.calendar.fromOrdinal(ordinal);
      if (day > options.to) break;
      if (day >= options.from) days.push(day);
    }
    const minuteFrom = days[Math.max(0, days.length - options.minuteDays)] ?? options.to;
    for (const id of options.ids) {
      const inst = market.find(id);
      if (!inst) throw new Error(`模擬行情沒有這一檔：${id}`);
      let rows: BarRow[] = [];
      const push = async (bar: Bar) => {
        rows.push({ table: 'bar', bar: { ...bar, source: 'sim' } });
        if (rows.length >= 5000) { storage.enqueueBars(rows); rows = []; await storage.flush(); }
      };
      const halted = new Set(options.halts?.[id] ?? []);
      for (const day of days) {
        if (halted.has(day)) continue;
        const minute = market.minuteBars(inst, day);
        if (!minute.length) continue;
        const daily = mergeBars(minute, '1d')[0];
        if (daily) { await push(daily); counts.daily++; }
        if (day >= minuteFrom) for (const bar of minute) { await push(bar); counts.minute++; }
      }
      storage.enqueueBars(rows);
      await storage.flush();
      const actions = market.corporateActions(inst, options.from, options.to).map((a) => ({ ...a, source: 'sim' }));
      await storage.saveCorporateActions(actions);
      counts.actions += actions.length;
    }
  } finally {
    await storage.close();
  }
  return counts;
}

const isMain = (() => {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]!) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (isMain) {
  let values;
  try {
    ({ values } = parseArgs({ options: {
      'data-dir': { type: 'string' }, ids: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' },
      'minute-days': { type: 'string' }, seed: { type: 'string' }, instruments: { type: 'string' },
    } }));
  } catch {
    console.error(USAGE);
    process.exit(2);
  }
  const ids = (values.ids ?? '').split(',').filter(Boolean);
  const from = values.from ?? '';
  const to = values.to ?? '';
  const minuteDays = Number(values['minute-days'] ?? 10);
  const seedValue = Number(values.seed ?? DEFAULT_CONFIG.seed);
  const instruments = Number(values.instruments ?? DEFAULT_CONFIG.instruments);
  if (!ids.length || !ids.every((id) => /^SIM:[A-Z0-9]+$/.test(id)) || !isTradingDayText(from) || !isTradingDayText(to) || from > to
    || !Number.isSafeInteger(minuteDays) || minuteDays < 0 || !Number.isSafeInteger(seedValue) || !Number.isSafeInteger(instruments)) {
    console.error(USAGE);
    process.exit(2);
  }
  const dataDir = prepareDataDir({ configured: values['data-dir'], env: process.env, home: homedir(), platform: currentPlatform() });
  if (!dataDir.ok) { console.error(`資料夾不能用：${dataDir.reason}`); process.exit(2); }
  const started = performance.now();
  const counts = await seed({ dir: dataDir.dir, ids, from, to, minuteDays, seed: seedValue, instruments });
  console.log(`寫好了：日 K ${counts.daily} 根、1 分 K ${counts.minute} 根、除權息 ${counts.actions} 筆（${((performance.now() - started) / 1000).toFixed(1)} 秒）`);
}
