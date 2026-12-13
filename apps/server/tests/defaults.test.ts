// 規格寫的 💡 預設值（docs/tasks/skeleton.md 第 4 段）：測試都自己帶上限，預設值改了沒有測試會發現（第 4 段第一輪審查 R1-S10）。
// 改預設值時連規格一起改，這裡跟著改。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_RETAIN } from '../src/core/bus.ts';
import { FUNNEL_INTERVAL_MS } from '../src/net/funnel.ts';
import { COOKIE_MAX_AGE } from '../src/net/devices.ts';
import { BODY_CHUNK_BYTES, LIMITS } from '../src/net/http.ts';
import { MAX_FRAGMENTS } from '../src/net/websocket.ts';
import { PUSH_TTL_SECONDS } from '../src/net/push.ts';
import { DEFAULT_SESSION_LIMITS } from '../src/net/session.ts';
import { HANDSHAKE_MS, MAX_LINE } from '../src/admin/protocol.ts';
import { DEFAULT_FUNNEL_TIMEOUT_MS, PUSH_TEST_DELAY_MS, TEST_NOTIFICATION } from '../src/server.ts';

test('連線的預設值和規格一樣', () => {
  assert.deepEqual(
    { ...DEFAULT_SESSION_LIMITS },
    { maxEvents: 10_000, maxBytes: 4 * 1024 * 1024, highWaterBytes: 64 * 1024, maxInstruments: 200, maxWatchlist: 1000, pingMs: 15_000, silenceMs: 30_000 },
  );
  assert.equal(DEFAULT_RETAIN, 2000);
  assert.deepEqual({ ...LIMITS }, { pairBody: 1024, pushBody: 4096, wsMessage: 64 * 1024, perfBody: 1024 * 1024 });
  assert.equal(MAX_FRAGMENTS, 1024);
  assert.equal(BODY_CHUNK_BYTES, 64 * 1024);
});

test('Funnel 的檢查、推播、cookie、管理通道的預設值和規格一樣', () => {
  assert.equal(FUNNEL_INTERVAL_MS, 30_000);
  assert.equal(DEFAULT_FUNNEL_TIMEOUT_MS, 5000);
  assert.equal(PUSH_TTL_SECONDS, 60);
  assert.equal(PUSH_TEST_DELAY_MS, 10_000);
  assert.deepEqual(TEST_NOTIFICATION, { title: 'iStock', body: '這是一則測試通知。' });
  assert.equal(COOKIE_MAX_AGE, 400 * 24 * 3600);
  assert.equal(HANDSHAKE_MS, 5000);
  assert.equal(MAX_LINE, 64 * 1024);
});
