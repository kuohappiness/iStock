// 模擬行情（istock.adapter-sim）的進入點：說明書 provides.adapter 對到這裡匯出的 adapter（docs/plans/core-formats.md 6.2）。
// 只開模擬行情時伺服器用它的時鐘（session，從 08:30 開始）；停住、快轉、斷線這類控制只從管理通道下（第 3、4 段）。
import type { AdapterFactory } from '@istock/sdk';
import { createSimAdapter, DEFAULT_CONFIG } from './adapter.ts';
import { createClock } from './clock.ts';

export const adapter: AdapterFactory = {
  create(context) {
    const seed = Number(context.settings.seed ?? DEFAULT_CONFIG.seed);
    const subscriptionLimit = Number(context.settings.subscriptionLimit ?? DEFAULT_CONFIG.subscriptionLimit);
    if (!Number.isSafeInteger(seed) || !Number.isSafeInteger(subscriptionLimit) || subscriptionLimit < 1) throw new Error('模擬行情的 seed 與 subscriptionLimit 要是整數');
    return createSimAdapter({ config: { ...DEFAULT_CONFIG, seed, subscriptionLimit, corporateActions: true }, clock: createClock({ kind: 'session' }), emit: context.emit });
  },
};

export { createSimAdapter, DEFAULT_CONFIG } from './adapter.ts';
export type { SimAdapter, SimAdapterConfig } from './adapter.ts';
export { createClock } from './clock.ts';
export type { ClockOptions, ManualClock, SessionClock } from './clock.ts';
export { isSessionClock } from './clock.ts';
export { createMarket } from './market.ts';
export type { DayPlan, Market, SimConfig, SimEvent } from './market.ts';
