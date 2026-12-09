// 第 6 段補審 N1：核心的訂閱一次全部送給轉接器（等回應最多 10 秒），轉接器自己限速（每 5 秒 40 個）。
// 用虛擬時鐘跑真的 createSubscriptionManager 與 createSinopacAdapter（假的 shioaji 用戶端）：一次要訂上百個時不會訂了又退、
// 來源剛恢復時也不會因為之前的失敗次數每一波都等到 60 秒。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSinopacAdapter } from '@istock/adapter-sinopac';
import { createSubscriptionManager } from '../src/core/subscriptions.ts';

async function run(n: number, purpose: 'watchlist' | 'viewing', responseMs: number, downMs = 0) {
  // ── 虛擬時鐘 ──
  let nowMs = 0;
  let seq = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const timers = {
    setTimeout(fn: () => void, ms: number) { const id = ++seq; pending.set(id, { at: nowMs + ms, fn }); return id; },
    clearTimeout(handle: unknown) { pending.delete(handle as number); },
  };
  const flush = async () => { for (let i = 0; i < 50; i++) await new Promise<void>((r) => setImmediate(r)); };
  const advanceTo = async (target: number) => {
    for (;;) {
      await flush();
      let next: [number, { at: number; fn: () => void }] | undefined;
      for (const entry of pending) if (entry[1].at <= target && (!next || entry[1].at < next[1].at || (entry[1].at === next[1].at && entry[0] < next[0]))) next = entry;
      if (!next) break;
      pending.delete(next[0]);
      nowMs = Math.max(nowMs, next[1].at);
      next[1].fn();
    }
    nowMs = target;
    await flush();
  };

  // ── 假的 shioaji 用戶端：每個請求 responseMs 後回成功；記下來源那邊訂著的 ──
  const codes = Array.from({ length: n }, (_, i) => String(1000 + i));
  const sent = { subscribe: 0, unsubscribe: 0, duplicateSubscribe: 0, failed: 0 };
  const atSource = new Set<string>();
  const later = <T>(value: T) => new Promise<T>((resolve) => { timers.setTimeout(() => resolve(value), responseMs); });
  const client = {
    get(path: string) {
      if (path === '/api/v1/info') return Promise.resolve({ ok: true, value: { simulation: true, agent_harness: { enabled: true, mode: 'all', bootstrap: 'one_shot_ipc' } } });
      if (path === '/api/v1/data/contracts') return Promise.resolve({ ok: true, value: { contracts: codes.map((code) => ({ code, exchange: 'TSE' })), total: n, max_page: 1 } });
      const m = /contracts\/(\w+)\/info/.exec(path);
      if (m) return Promise.resolve({ ok: true, value: { code: m[1], exchange: 'TSE', name: 'x', unit: 1000, reference: 50, limit_up: 55, limit_down: 45, update_date: '2026/12/04' } });
      return Promise.resolve({ ok: false, error: { kind: 'network' } });
    },
    post(path: string, body: { code: string; quote_type: string }) {
      const key = `${body.code}|${body.quote_type}`;
      if (nowMs < downMs) { sent.failed++; return later({ ok: false, error: { kind: 'network' } }); }
      if (path.endsWith('/unsubscribe')) { sent.unsubscribe++; return later(0).then(() => { atSource.delete(key); return { ok: true, value: {} }; }); }
      sent.subscribe++;
      return later(0).then(() => { if (atSource.has(key)) sent.duplicateSubscribe++; atSource.add(key); return { ok: true, value: {} }; });
    },
    stream() { return () => {}; },
  };
  const adapter = createSinopacAdapter({ client: client as unknown as Parameters<typeof createSinopacAdapter>[0]["client"], expectSimulation: true, emit: () => {}, systemNow: () => nowMs * 1000, timers });
  const warns: Record<string, number> = {};
  const manager = createSubscriptionManager({
    adapter, limit: 200, systemNow: () => nowMs * 1000, timers,
    events: { onStarted() {}, onStopped() {} },
    log: { info() {}, warn(event: string) { warns[event] = (warns[event] ?? 0) + 1; }, error(event: string) { warns[event] = (warns[event] ?? 0) + 1; }, flush: async () => {}, close: async () => {} },
  });
  await adapter.instruments();
  manager.setDemand('watchlist', purpose, codes.map((c) => `TWSE:${c}`));
  const want = manager.units().length;
  let doneAt: number | undefined;
  for (let t = 50; t <= 600_000; t += 50) {
    await advanceTo(t);
    manager.tick();
    const units = manager.units();
    if (units.length === want && units.every((u: { state: string }) => u.state === 'active') && pending.size === [...pending.values()].filter((p) => p.at - nowMs > 0).length) {
      // 全部 active，而且轉接器的排隊都送完了（沒有還在路上的請求）
      await advanceTo(t + 20_000);
      manager.tick();
      const again = manager.units();
      if (again.length === want && again.every((u: { state: string }) => u.state === 'active')) { doneAt = t; break; }
    }
  }
  return { want, doneAt, sent, sourceHas: atSource.size, warns };
}


test('補審 N1：一次訂 200 個（100 檔成交加五檔）約 20 秒訂完，送給來源的訂閱剛好 200 個、退訂 0，限速排滿不記 log', async () => {
  const r = await run(100, 'viewing', 20);
  assert.equal(r.want, 200);
  assert.ok(r.doneAt !== undefined && r.doneAt <= 30_000, `訂完：${r.doneAt}`);
  assert.deepEqual([r.sent.subscribe, r.sent.unsubscribe, r.sourceHas], [200, 0, 200]);
  assert.deepEqual(r.warns, {});
});

test('補審 N1 的再審：來源斷了 64 秒才恢復，200 個在恢復後 40 秒內訂完（不因之前的失敗次數每一波等 60 秒）', async () => {
  const r = await run(100, 'viewing', 20, 64_000);
  assert.ok(r.doneAt !== undefined && r.doneAt - 64_000 <= 40_000, `恢復後 ${(r.doneAt ?? NaN) - 64_000} 毫秒訂完`);
  assert.deepEqual([r.sent.unsubscribe, r.sourceHas], [0, 200]);
});
