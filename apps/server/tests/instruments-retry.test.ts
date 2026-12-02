// 開機時來源還沒起來（例如 shioaji 還在登入）：商品清單查不到，之後自己再查，查到了快照也補上（第 8 段握手實測）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { at, startHarness, tempDir } from './harness.ts';

test('商品清單開機時查不到：隔一段時間自己再查，查到了快照補上、status 不再寫失敗；查詢沒有被停掉', async (t) => {
  let failures = 2;
  let calls = 0;
  const h = await startHarness({
    dir: tempDir(t), start: at('10:00:00'),
    onAdapter(sim) {
      const real = sim.instruments.bind(sim);
      sim.instruments = async () => {
        calls++;
        if (failures > 0) { failures--; return { ok: false, error: { code: 'disconnected', message: 'not ready' } }; }
        return real();
      };
    },
  });
  t.after(() => h.stop());
  assert.equal(h.core.instrumentList().length, 0, '開機時查不到');
  assert.equal(h.core.status().instruments, 0);
  assert.equal(h.core.status().instrumentsFailure?.code, 'disconnected');
  assert.equal(h.core.status().instrumentsFailure?.message, 'not ready', '轉接器的錯誤說明（例如 HTTP 的狀態碼）也帶出來，status 印得出原因');
  assert.equal(h.core.snapshots.all().length, 0);
  // 第一次 tick 馬上再查（還是失敗），之後 30 秒、60 秒
  // 再查是在背景（先讀儲存、再問來源）：等它真的問了，不靠固定的時間（CI 的機器忙時比較慢）。
  await h.advance(at('10:00:01'));
  assert.ok(await h.waitFor(() => calls >= 2, 15_000), '第一次 tick 之後再查一次');
  assert.equal(calls, 2);
  assert.equal(h.core.instrumentList().length, 0);
  await h.advance(at('10:00:35'));
  await h.settle();
  assert.equal(calls, 2, '下一次要等加倍後的 60 秒');
  assert.ok(await h.waitFor(() => h.core.instrumentList().length > 0, 15_000), '查到了');
  assert.equal(calls, 3);
  assert.equal(h.core.status().instrumentsFailure, undefined);
  assert.equal(h.core.status().scheduler?.halted, undefined, '查不到不會停掉查詢');
  assert.ok(await h.waitFor(() => h.core.snapshots.all().some((s) => s.volume > 0), 15_000), '快照補上');
});
