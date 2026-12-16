// 大盤指數第 1 段「模擬指數在自選股會跳」：用模擬行情的伺服器，裝置訂模擬加權（SIM:IX0001），
// 收得到成交、走勢的 1 分 K 與快照；指數只有成交（liveKinds），五檔的資料流沒有資料。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { at, startServer, wsConnect } from './server-harness.ts';

const INDEX = 'SIM:IX0001';

test('大盤指數第 1 段：模擬加權訂得到、會跳（成交、1 分 K、快照），沒有五檔，商品清單裡是 TAIEX「模擬加權」', async (t) => {
  const s = await startServer(t, { start: at('09:30:00') });
  const { cookie } = await s.pair();
  const ws = await wsConnect(s.port, { headers: { Cookie: cookie } });
  assert.equal(ws.status, 101);
  await ws.waitFor((m) => m.type === 'hello');
  ws.send({ type: 'subscribe', purpose: 'viewing', instruments: [INDEX] });
  await ws.waitFor((m) => m.type === 'subscribed');
  await s.settle();
  await s.advance(120_000);
  await s.settle();
  const data = (prefix: string) => ws.messages.filter((m) => m.type === 'data' && String(m.stream).startsWith(prefix));
  await ws.waitFor((m) => m.type === 'data' && String(m.stream).startsWith('bar|'));
  const trades = data(`trade|${INDEX}`);
  assert.ok(trades.length > 1, '成交會跳');
  assert.ok(new Set(trades.map((m) => (m.data as { price: number }).price)).size > 1, '價格會變');
  assert.ok(data(`bar|${INDEX}|regular|1m`).length > 0, '走勢的 1 分 K');
  assert.ok(data(`snapshot|${INDEX}`).length > 0, '快照');
  assert.equal(data('book|').length, 0, '指數沒有五檔');
  const list = s.core.instrumentList().find((i) => i.instrument === INDEX)!;
  assert.deepEqual([list.symbol, list.name, list.kind], ['TAIEX', '模擬加權', 'index']);
  ws.close();
});
