// 端對端測試用的伺服器：模擬行情加自編的庫存（帳務第 3 段 3b）。庫存由測試經管理通道給（test.holdings），不開帳務資料庫；
// 裝置按的「更新」與「取消」記著，test.holdings-asked 拿。其他照正式的 run.ts；只收 harness.ts 與量測（holdings-measure.ts）會給的那幾個參數。
import '../../src/markets.ts';
import { parseArgs } from 'node:util';
import type { HoldingsState } from '@istock/model';
import { createClock, createSimAdapter, DEFAULT_CONFIG } from '@istock/adapter-sim';
import { createCalendar, holidayTables } from '../../src/core/calendar.ts';
import { currentPlatform } from '../../src/platform/index.ts';
import { runServer } from '../../src/server.ts';

const text = { type: 'string' } as const;
const { values } = parseArgs({ options: { 'data-dir': text, vault: text, port: text, day: text, 'start-at': text, instruments: text, 'web-root': text, scenario: text, 'subscription-limit': text } });
const subscriptionLimit = Number(values['subscription-limit'] ?? DEFAULT_CONFIG.subscriptionLimit);
const scenario = values.scenario === 'stress' ? 'stress' : 'normal';
const clock = createClock({ kind: 'session', day: values.day!, startAt: values['start-at']! });

let state: HoldingsState | null = null;
const listeners: ((state: HoldingsState | null) => void)[] = [];
const asked: string[] = [];
const outcome = await runServer({
  dataDir: values['data-dir']!, platform: currentPlatform(), clock, venue: 'SIM',
  createAdapter: (emit) => createSimAdapter({ config: { ...DEFAULT_CONFIG, instruments: Number(values.instruments), scenario, subscriptionLimit, corporateActions: true }, clock, emit }),
  calendar: createCalendar(holidayTables()), quota: subscriptionLimit, port: Number(values.port), vault: 'memory', signals: process,
  webRoot: values['web-root'], echo: (line) => console.log(line),
  commands: (host) => {
    host.holdings({
      state: () => state, onChange: (fn) => { listeners.push(fn); },
      refresh: () => { asked.push('refresh'); }, cancel: () => { asked.push('cancel'); }, close: () => {},
    });
    return {
      'test.holdings': (args) => {
        state = (args as { state: HoldingsState | null }).state;
        for (const fn of listeners) fn(state);
        return {};
      },
      'test.holdings-asked': () => asked,
    };
  },
});
if (!outcome.ok) process.exitCode = outcome.code;
