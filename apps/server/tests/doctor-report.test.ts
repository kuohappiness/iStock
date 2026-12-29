// istock-admin doctor 印的樣子與結束代碼（admin/doctor-report.ts，骨架回顧改善 15）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { doctorExit, doctorLines, portEntrance, socketEntrance } from '../src/admin/doctor-report.ts';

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

test('一般部署的連線檢查：只有 127.0.0.1 算通過；兩項看同一份位址；還沒開是「還在啟動」', async () => {
  const asked: number[] = [];
  const lan = async (port: number) => { asked.push(port); return { ok: port === 8700, detail: `試了 ${port}` }; };
  const results = async (address: { address: string; port: number } | undefined) => (await portEntrance(address, lan)).map((c) => [c.ok, c.pending ?? false, c.detail]);
  assert.deepEqual(await results({ address: '127.0.0.1', port: 8700 }), [[true, false, '試了 8700'], [true, false, '']]);
  for (const address of ['0.0.0.0', '::', '::1', '192.0.2.1']) assert.deepEqual(await results({ address, port: 8701 }), [[false, false, '試了 8701'], [false, false, '']], address);
  assert.deepEqual(asked, [8700, 8701, 8701, 8701, 8701]);
  assert.deepEqual((await results(undefined)).map((c) => c.slice(0, 2)), [[false, true], [false, true]]);
  assert.equal(asked.length, 5, '還沒開時不試');
});

test('Linux 部署的連線檢查：聽的要是設定的 socket；還沒開時 TCP 埠那一項照樣查', () => {
  const socket = { path: '/run/shared/server.sock', check: () => ({ ok: true, detail: '權限對' }), noTcp: () => ({ ok: false, detail: '有 1 個' }) };
  const results = (listening: unknown) => socketEntrance(listening, socket).map((c) => [c.ok, c.pending ?? false, c.detail]);
  assert.deepEqual(results(socket.path), [[true, false, '權限對'], [false, false, '有 1 個']]);
  for (const other of ['/run/other.sock', { address: '127.0.0.1', port: 8700 }]) assert.deepEqual(results(other)[0], [false, false, '聽的不是設定的 socket']);
  for (const none of [undefined, null]) assert.deepEqual(results(none).map((c) => c.slice(0, 2)), [[false, true], [false, false]]);
});
