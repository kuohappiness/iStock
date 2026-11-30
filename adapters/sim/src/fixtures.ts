// 測試資料的產生器（D-002 第 7 點 C 批、docs/tasks/skeleton.md 第 1 段）：tests/fixtures/ 裡的檔只放這種產生器的輸出，
// 第一行寫產生器、種子與參數；pnpm fixtures:check 照第一行重新產生、逐字比對。
// 用法：fixture({ seed, params }) 回傳整個檔的內容（JSON，一行一筆）。
import { localTextToMicros } from '@istock/sdk';
import type { MarketData } from '@istock/sdk';
import { createSimAdapter, DEFAULT_CONFIG } from './adapter.ts';
import { createClock } from './clock.ts';
import type { ManualClock } from './clock.ts';

export interface FixtureParams {
  /** 哪幾檔（SIM:A001 這種）。 */
  instruments: string[];
  day: string;
  /** 台北時間 HH:MM:SS，含頭不含尾。 */
  from: string;
  to: string;
  kinds?: ('trade' | 'book')[];
}

export async function fixture(options: { seed: number; params: FixtureParams }): Promise<string> {
  const { seed, params } = options;
  const clock = createClock({ kind: 'manual', day: params.day }) as ManualClock;
  const events: MarketData[] = [];
  const sim = createSimAdapter({ config: { ...DEFAULT_CONFIG, seed, subscriptionLimit: 1000 }, clock, emit: (data) => events.push(data) });
  for (const id of params.instruments) {
    for (const kind of params.kinds ?? ['trade', 'book']) {
      const result = await sim.subscribe(id, kind);
      if (!result.ok) throw new Error(result.error.message);
    }
  }
  const from = localTextToMicros(`${params.day}T${params.from}`);
  const to = localTextToMicros(`${params.day}T${params.to}`);
  clock.set(from - 1);
  sim.pump();
  events.length = 0;
  clock.set(to - 1);
  sim.pump();
  const header = JSON.stringify({ fixture: { generator: 'adapters/sim/src/fixtures.ts', seed, params } });
  const lines = events.filter((e) => e.type !== 'sourceStatus').map((e) => JSON.stringify(e));
  return `${header.slice(0, -1)},\n"events":[\n${lines.join(',\n')}\n]}\n`;
}
