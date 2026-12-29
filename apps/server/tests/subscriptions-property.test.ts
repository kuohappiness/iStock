// 3-7 訂閱與額度的整類性質（第 3 段第四輪審查 R4-S5）：亂數的操作（換檔、拿掉裝置、改額度、保留時間到）、照順序處理的來源、
// 回應可以晚到；全部有回應之後，來源訂著的和管理員以為訂著的一樣；
// 來源的額度和管理員的一樣，過程中一次都不會回額度用完（送訂閱之前先等退訂、等的時候不要了的不送）。種子固定，失敗時印出種子與步驟。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AdapterResult, InstrumentId, LiveKind } from '@istock/sdk';
import { createSubscriptionManager } from '../src/core/subscriptions.ts';

/** 小的亂數產生器（mulberry32），種子固定。 */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 照送出的順序一個一個處理的來源，額度 quota；每個請求的回應要等測試放行（可以晚到）。 */
function orderedSource(quota: number) {
  const active = new Set<string>();
  let rejected = 0;
  const waiting: (() => void)[] = [];
  const enqueue = <T>(apply: () => T) => new Promise<T>((resolve) => { waiting.push(() => resolve(apply())); });
  return {
    active,
    pending: () => waiting.length,
    rejected: () => rejected,
    /** 放行最前面的 n 個（照送出的順序）。 */
    release(n: number) { for (const run of waiting.splice(0, n)) run(); },
    subscribe(instrument: string, kind: LiveKind): Promise<AdapterResult<void>> {
      return enqueue((): AdapterResult<void> => {
        if (active.size >= quota) { rejected++; return { ok: false, error: { code: 'quotaExceeded', message: 'quota' } }; }
        active.add(`${instrument}|${kind}`);
        return { ok: true, value: undefined };
      });
    },
    unsubscribe(instrument: string, kind: LiveKind): Promise<void> {
      return enqueue(() => { active.delete(`${instrument}|${kind}`); });
    },
  };
}

const IDS = ['SIM:A', 'SIM:B', 'SIM:C', 'SIM:D', 'SIM:E', 'SIM:F'];

test('3-7 性質：亂數的操作與晚到的回應之後，來源訂著的和管理員的一致、來源不會回額度用完（R4-S5）', async () => {
  for (let seed = 1; seed <= 300; seed++) {
    const random = rng(seed);
    const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
    const limit = 4;
    const source = orderedSource(limit);
    let now = 1_000_000_000;
    const m = createSubscriptionManager({
      adapter: source, limit, systemNow: () => now, retentionMicros: 5_000_000,
      timers: { setTimeout: () => 0, clearTimeout() {} },
      events: { onStarted() {}, onStopped() {} },
    });
    const steps: string[] = [];
    for (let i = 0; i < 40; i++) {
      const op = random();
      if (op < 0.45) {
        const device = pick(['d1', 'd2']);
        const list = IDS.filter(() => random() < 0.3);
        steps.push(`${device} viewing ${list.join(',')}`);
        m.setDemand(device, pick(['viewing', 'watchlist', 'recent'] as const), list);
      } else if (op < 0.55) {
        const device = pick(['d1', 'd2']);
        steps.push(`remove ${device}`);
        m.removeDevice(device);
      } else if (op < 0.65) {
        now += 6_000_000;
        steps.push('retention passes');
        m.tick();
      } else {
        const n = 1 + Math.floor(random() * 3);
        steps.push(`release ${n}`);
        source.release(n);
      }
      // 讓已經回來的回應跑完（不放行來源的）。
      for (let k = 0; k < 5; k++) await Promise.resolve();
    }
    // 最後全部放行（放行之後可能又送出新的，一直放到沒有）。
    for (let round = 0; round < 50 && source.pending(); round++) {
      source.release(source.pending());
      for (let k = 0; k < 10; k++) await Promise.resolve();
    }
    await m.settled();
    const managed = new Set(m.units().filter((u) => u.state === 'active').map((u) => `${u.instrument}|${u.kind}`));
    const context = `seed ${seed}\n${steps.join('\n')}`;
    assert.equal(source.pending(), 0, context);
    assert.deepEqual([...source.active].sort(), [...managed].sort(), context);
    assert.equal(source.rejected(), 0, `來源不會回額度用完（送訂閱之前先等退訂、不要了的不送）\n${context}`);
    assert.equal(m.limit, limit, context);
  }
});

test('要的比額度多：換群組、加減自選股、換正在看的、裝置離開、額度變了、換日、來源限速或斷線恢復之後，該訂的馬上都訂著，不用等之後的 tick', async () => {
  for (let seed = 1; seed <= 200; seed++) {
    const random = rng(seed);
    const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
    const active = new Set<string>();
    let source: 'ok' | 'busy' | 'down' = 'ok';
    let limit = 4;
    let now = 1_000_000_000;
    let order: InstrumentId[] = [];
    let viewing: InstrumentId | undefined;
    const m = createSubscriptionManager({
      adapter: {
        async subscribe(instrument, kind): Promise<AdapterResult<void>> {
          if (source === 'busy' && random() < 0.7) return { ok: false, error: { code: 'rateLimited', message: 'later', retryAfterMs: 1000 } };
          if (source === 'down') return { ok: false, error: { code: 'disconnected', message: 'down' } };
          active.add(`${instrument}|${kind}`);
          return { ok: true, value: undefined };
        },
        async unsubscribe(instrument, kind) { active.delete(`${instrument}|${kind}`); },
      },
      limit, systemNow: () => now, retentionMicros: 0, timers: { setTimeout: () => 0, clearTimeout() {} }, events: { onStarted() {}, onStopped() {} },
    });
    const steps: string[] = [];
    // 照規則自己算一次：正在看的那一檔兩個，其餘照自選股的順序各一個。
    const wanted = () => [...(viewing ? [`${viewing}|trade`, `${viewing}|book`] : []), ...order.filter((id) => id !== viewing).map((id) => `${id}|trade`)].slice(0, limit).sort();
    const change = () => {
      const op = random();
      if (op < 0.5) {
        // 換群組、加、減：順序也跟著換。
        order = IDS.filter(() => random() < 0.8).sort(() => random() - 0.5);
        m.setWatchlistOrder(order);
        m.setDemand('d1', 'watchlist', order);
      } else if (op < 0.75) { viewing = random() < 0.3 ? undefined : pick(IDS); m.setDemand('d1', 'viewing', viewing ? [viewing] : []); }
      else if (op < 0.8) { order = []; viewing = undefined; m.removeDevice('d1'); }
      else if (op < 0.95) { limit = pick([3, 4, 5]); m.setLimit(limit); }
      else m.newDay();
      steps.push(`${source} 額度 ${limit} 看 ${viewing ?? '沒有'} 自選 ${order.join(',')}`);
    };
    for (let i = 0; i < 25; i++) {
      // 來源不順的時候照樣一直換，tick 照跑：沒分到的、等著再試的混在一起。
      source = pick(['ok', 'busy', 'down'] as const);
      for (let k = 0; k < 3; k++) { change(); await m.settled(); now += pick([50_000, 1_500_000, 20_000_000]); m.tick(); await m.settled(); }
      // 恢復：等著再試的最多 60 秒，到了的那一次 tick 就都訂上。
      source = 'ok';
      now += 61_000_000;
      m.tick();
      await m.settled();
      assert.deepEqual([...active].sort(), wanted(), `seed ${seed} 恢復之後\n${steps.join('\n')}`);
      // 來源正常時：換了就訂好，不靠 tick。
      for (let k = 0; k < 2; k++) { change(); await m.settled(); assert.deepEqual([...active].sort(), wanted(), `seed ${seed} 換了之後\n${steps.join('\n')}`); }
    }
  }
});
