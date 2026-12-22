// 測試用的假市場（台指期第 1 段）：引用這一支就裝上，台股的規則由 tools/run-tests.mjs 先裝好了。
// - NITE：一天兩段，前一個交易日 15:00 開的夜盤過了午夜才收；沒有開盤前，換日和開盤是同一刻。時段照期交所的形狀，其他的都是虛構的。
//   12 月 24、25 日休市，長假前一晚（23 日）的夜盤不開：28 日只有日盤。
// - ZONE：有日光節約時間的時區。
// - LATE：當天下午開的那一段過了午夜才收；上午那一段收盤後還收 10 分鐘延後的成交；12 月 9 日收在午夜整。
import { installMarkets } from '@istock/model';
import type { MarketRules } from '@istock/model';

export const NITE: MarketRules = {
  id: 'nite', title: '假的夜盤市場', venues: ['NITE'], timeZone: 'Asia/Taipei', utcOffset: '+08:00', currency: 'TWD',
  sessions: [
    { id: 'night', on: 'previous', open: '15:00', close: '29:00', lateUntil: '29:00' },
    { id: 'day', open: '08:45', close: '13:45', lateUntil: '14:00' },
  ],
  holidays: {
    years: [2026],
    closed: [{ day: '2026-12-24', name: '虛構的休市日' }, { day: '2026-12-25', name: '虛構的休市日' }],
    exceptions: [{ day: '2026-12-28', sessions: [{ id: 'day' }] }],
  },
  kinds: { future: { lotSize: 1, tickRule: 'nite-point', multiplier: 200, corporateActions: false } },
  tickRules: [{ name: 'nite-point', decimals: 0, bands: [{ from: 0, tick: 1 }] }],
};

export const ZONE: MarketRules = {
  id: 'zone', title: '假的日光節約時間市場', venues: ['ZONE'], timeZone: 'America/New_York', currency: 'USD',
  sessions: [{ id: 'day', open: '09:30', close: '16:00', lateUntil: '16:15', preopen: '04:00' }],
  kinds: {},
};

export const LATE: MarketRules = {
  id: 'late', title: '假的收得很晚的市場', venues: ['LATE'], timeZone: 'Asia/Taipei', utcOffset: '+08:00', currency: 'TWD',
  sessions: [
    { id: 'morning', open: '09:00', close: '12:00', lateUntil: '12:10', preopen: '08:00' },
    { id: 'evening', open: '13:00', close: '25:00', lateUntil: '25:00' },
  ],
  holidays: { years: [], closed: [], exceptions: [{ day: '2026-12-09', sessions: [{ id: 'morning' }, { id: 'evening', close: '24:00', lateUntil: '24:00' }] }] },
  kinds: {},
};

installMarkets([NITE, ZONE, LATE]);
