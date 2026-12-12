// istock-admin doctor 印的樣子與結束代碼（admin/doctor-report.ts，骨架回顧改善 15）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { doctorExit, doctorLines } from '../src/admin/doctor-report.ts';

const ok = { name: '甲', ok: true, detail: '' };
const bad = { name: '乙', ok: false, detail: '原因' };
const starting = { name: '丙', ok: false, pending: true, detail: '還在啟動的說明' };

test('改善 15：還在啟動的項目印「還在啟動」、不算沒通過；有沒通過的照樣是 1', () => {
  assert.deepEqual(doctorLines([ok, ok]), ['通過｜甲', '通過｜甲', '全部通過：2 項']);
  assert.equal(doctorExit([ok, ok]), 0);
  assert.deepEqual(doctorLines([ok, starting]), ['通過｜甲', '還在啟動｜丙｜還在啟動的說明', '還沒查完：1 項要等伺服器啟動好才查得了，等一兩分鐘再跑一次 doctor（其他 1 項通過）']);
  assert.equal(doctorExit([ok, starting]), 3);
  assert.deepEqual(doctorLines([bad, starting]).at(-1), '沒通過：1 項（另外 1 項要等伺服器啟動好才查得了）');
  assert.equal(doctorExit([bad, starting]), 1);
  assert.deepEqual(doctorLines([bad]), ['沒通過｜乙｜原因', '沒通過：1 項']);
  assert.equal(doctorExit([bad]), 1);
});
