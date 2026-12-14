// 控制面板的「裝置」頁（tools/panel-devices.mjs）對真的伺服器跑一次：配對碼、配對之後的裝置清單、撤銷。
// tools 那邊的單元測試用假的 istock-admin；這裡確認真的回應（時間是微秒）換算得對。
// 用非同步的 spawn：同一個程序裡的伺服器要繼續處理管理通道，spawnSync 會把它卡住。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer } from './server-harness.ts';

const TOOL = fileURLToPath(new URL('../../../tools/panel-devices.mjs', import.meta.url));

interface Answer { ok: boolean; error?: string; result?: any }

function panel(args: string[]): Promise<{ code: number | null; answer: Answer; lines: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [TOOL, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    const timer = setTimeout(() => { child.kill(); reject(new Error(`panel-devices ${args[0]}：30 秒內沒有結束`)); }, 30_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      const lines = stdout.trim().split('\n');
      resolve({ code, answer: JSON.parse(lines.at(-1)!) as Answer, lines: lines.length });
    });
  });
}

test('裝置頁對真的伺服器：配對碼約 5 分鐘、配好的裝置是今天配的且剛剛連線、撤銷之後只算台數', async (t) => {
  const s = await startServer(t, { start: Date.now() * 1000 });
  const before = Date.now();
  const pair = await panel(['pair', '--data-dir', s.dir]);
  assert.equal(pair.code, 0, JSON.stringify(pair.answer));
  assert.equal(pair.lines, 1, '只印一行');
  assert.match(pair.answer.result.code, /^[A-Z2-9]{8}$/);
  assert.ok(pair.answer.result.seconds > 240 && pair.answer.result.seconds <= 300, `剩 ${pair.answer.result.seconds} 秒`);
  assert.ok(pair.answer.result.issued >= before);

  const outcome = await s.devices.pair(pair.answer.result.code, 'iPhone Safari');
  assert.ok(outcome.ok);
  const list = await panel(['devices', '--data-dir', s.dir]);
  assert.equal(list.code, 0, JSON.stringify(list.answer));
  const [device] = list.answer.result.devices;
  assert.equal(list.answer.result.devices.length, 1);
  assert.equal(device.label, 'iPhone Safari');
  assert.match(device.id, /^[0-9a-f]{18}$/);
  assert.equal(device.lastSeen, '剛剛');
  const today = new Date();
  assert.ok(device.paired.startsWith(`${today.getMonth() + 1}/${today.getDate()} `), device.paired);
  assert.ok(Math.abs(device.pairedMs - Date.now()) < 60_000, '配對時間是毫秒、就是剛剛');

  const revoke = await panel(['revoke', device.id, '--data-dir', s.dir]);
  assert.deepEqual(revoke.answer, { ok: true, result: { revoked: 1 } });
  const after = await panel(['devices', '--data-dir', s.dir]);
  assert.deepEqual(after.answer.result, { devices: [], revoked: 1 });
  const again = await panel(['revoke', device.id, '--data-dir', s.dir]);
  assert.equal(again.code, 1);
  assert.match(again.answer.error!, /沒有這台裝置/);
});
