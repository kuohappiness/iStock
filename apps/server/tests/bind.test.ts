// 第 4 段 4-4：伺服器只聽 127.0.0.1（D-004 第 7 點）。從這台機器的其他網路位址連，一律連不上。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { startServer } from './server-harness.ts';

const tryConnect = (host: string, port: number) => new Promise<'connected' | string>((resolve) => {
  const socket = connect({ host, port });
  socket.setTimeout(2000, () => { socket.destroy(); resolve('timeout'); });
  socket.once('connect', () => { socket.destroy(); resolve('connected'); });
  socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'error'));
});

test('4-4 伺服器只聽 127.0.0.1：從容器的其他網路位址（含 ::1、127.0.0.2）都連不上', async (t) => {
  const s = await startServer(t);
  const address = s.http.server.address();
  assert.ok(address && typeof address === 'object');
  assert.equal(address.address, '127.0.0.1');
  assert.equal(await tryConnect('127.0.0.1', s.port), 'connected');
  const others = Object.values(networkInterfaces()).flat().filter((i) => i && !i.internal).map((i) => i!.address);
  const candidates = [...new Set(['::1', ...(process.platform === 'linux' ? ['127.0.0.2'] : []), ...others])];
  t.diagnostic(`試了 ${candidates.length} 個其他的位址（外部網卡 ${others.length} 個）`);
  for (const host of candidates) {
    const outcome = await tryConnect(host, s.port);
    assert.notEqual(outcome, 'connected', `從其他位址連上了（第 ${candidates.indexOf(host) + 1} 個）`);
  }
  // CI 與雲端的機器都有外部網卡：沒有的話，這個測試只證明了 ::1 與 127.0.0.2。
  if (others.length === 0) t.diagnostic('這台機器沒有外部網卡');
});
