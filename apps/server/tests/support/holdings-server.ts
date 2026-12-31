// 端對端測試用的伺服器：模擬行情加自編的庫存（帳務第 3 段 3b）。庫存由測試經管理通道給（test.holdings），不開帳務資料庫；
// 裝置按的「更新」與「取消」記著，test.holdings-asked 拿。給了 --analysis-idle-ms 就接上交易分析（live-books.ts），那是算好的多久沒人問就放掉。其他照正式的 run.ts；只收 harness.ts 與量測（holdings-measure.ts）會給的那幾個參數。
import '../../src/markets.ts';
import { parseArgs } from 'node:util';
import type { HoldingsState } from '@istock/model';
import { createClock, createSimAdapter, DEFAULT_CONFIG } from '@istock/adapter-sim';
import { createCalendar, holidayTables } from '../../src/core/calendar.ts';
import { currentPlatform } from '../../src/platform/index.ts';
import { runServer } from '../../src/server.ts';
import { createAnalysis } from '../../src/analysis/service.ts';
import { liveBooks, marketSettings, putPrices } from './live-books.ts';
import type { BooksStep } from './live-books.ts';

const text = { type: 'string' } as const;
const { values } = parseArgs({ options: { 'data-dir': text, vault: text, port: text, day: text, 'start-at': text, instruments: text, 'web-root': text, scenario: text, 'subscription-limit': text, 'analysis-idle-ms': text } });
const subscriptionLimit = Number(values['subscription-limit'] ?? DEFAULT_CONFIG.subscriptionLimit);
const scenario = values.scenario === 'stress' ? 'stress' : 'normal';
const clock = createClock({ kind: 'session', day: values.day!, startAt: values['start-at']! });

let state: HoldingsState | null = null;
const listeners: ((state: HoldingsState | null) => void)[] = [];
const asked: string[] = [];
const idleMs = values['analysis-idle-ms'];
// 開過幾個背景執行緒：看得出交易分析放掉之後真的再算了一次
let threads = 0;
process.on('worker', () => { threads++; });
if (idleMs !== undefined) await putPrices(values['data-dir']!);
const books = idleMs === undefined ? undefined : await liveBooks();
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
    if (books) {
      // 市場都抓齊了才接上，不然會先算一次「還沒齊」
      const ready = Promise.all(Object.entries(marketSettings()).map(([key, value]) => host.storage.setSetting(key, value)));
      const analysis = createAnalysis({ source: books, storage: host.storage, dataDir: values['data-dir']!, indexes: () => [], log: host.log, idleMs: Number(idleMs) });
      host.analysis(analysis);
      host.onStop(() => analysis.close());
      void ready.then(() => books.read());
    }
    return {
      'test.threads': () => ({ threads }),
      'test.books': (args) => { books!.step((args as { step: BooksStep }).step); return {}; },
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
