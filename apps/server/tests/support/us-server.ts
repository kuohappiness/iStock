// 端對端測試用的伺服器：模擬行情（SIM）加自編的美股（us-feed.ts），兩個市場一起跑。只收 harness.ts 會給的那幾個參數，其他照正式的 run.ts。
// 第一次啟動先寫 SPY、NVDA 的歷史：前 40 個交易日的日 K（只算正規盤），與最近 3 天加今天到現在的 1 分 K（四個時段）。
// 環境變數 US_DETAILS_DELAY：查商品資料要多久（毫秒）。
import '../../src/markets.ts';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { marketDays, mergeBars, MICROS_PER_MINUTE } from '@istock/model';
import { createClock, createSimAdapter, DEFAULT_CONFIG } from '@istock/adapter-sim';
import { createCalendar, holidayTables } from '../../src/core/calendar.ts';
import { currentPlatform } from '../../src/platform/index.ts';
import { runServer } from '../../src/server.ts';
import { openStorage } from '../../src/storage/storage.ts';
import type { BarRow } from '../../src/storage/market-db.ts';
import { minuteBars, NVDA, regularBars, SPY, withUs } from './us-feed.ts';

const text = { type: 'string' } as const;
const { values } = parseArgs({ options: { 'data-dir': text, vault: text, port: text, day: text, 'start-at': text, instruments: text, 'web-root': text } });
const clock = createClock({ kind: 'session', day: values.day!, startAt: values['start-at']! });

async function seedUs(dir: string, now: number): Promise<void> {
  const days = marketDays('US');
  const storage = await openStorage({ dir });
  try {
    for (const id of [SPY, NVDA]) {
      let day = days.current(now);
      for (let i = 0; i <= 40; i++, day = days.previous(day)) {
        const minute = i <= 3 ? minuteBars(id, day).filter((b) => b.start + MICROS_PER_MINUTE <= now) : [];
        const rows: BarRow[] = [...(i > 0 ? mergeBars(regularBars(id, day), '1d') : []), ...minute].map((bar) => ({ table: 'bar', bar }));
        storage.enqueueBars(rows);
        await storage.flush();
      }
    }
  } finally { await storage.close(); }
}
const MARK = 'us-seeded';
if (!existsSync(join(values['data-dir']!, MARK))) {
  await seedUs(values['data-dir']!, clock.now());
  writeFileSync(join(values['data-dir']!, MARK), '');
}
const outcome = await runServer({
  dataDir: values['data-dir']!, platform: currentPlatform(), clock, venue: 'SIM', otherVenues: ['US'],
  createAdapter: (emit) => withUs(createSimAdapter({ config: { ...DEFAULT_CONFIG, instruments: Number(values.instruments), corporateActions: true }, clock, emit }), clock, emit, Number(process.env.US_DETAILS_DELAY ?? 0)),
  calendar: createCalendar(holidayTables()), quota: DEFAULT_CONFIG.subscriptionLimit, port: Number(values.port), vault: 'memory', signals: process,
  // THIN 當成 Tiingo 沒有的（日 K 的圖上寫原因）
  commands: (host) => { host.dailyHistory(async (id) => (id === 'US:THIN' ? { note: 'notFound' } : undefined)); return {}; },
  webRoot: values['web-root'], echo: (line) => console.log(line),
});
if (!outcome.ok) process.exitCode = outcome.code;
