// 裝置的 WebSocket 在背景時斷線（apps/web/src/data/connection.ts）：電腦（retryHidden）一分鐘試一次，手機等切回前景。
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { Connection, HIDDEN_RETRY_MS } from '../src/data/connection.ts';

class FakeSocket {
  static OPEN = 1;
  static made: FakeSocket[] = [];
  readyState = 0;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() { FakeSocket.made.push(this); }
  send(): void {}
  close(): void {}
  /** 連上、伺服器打了招呼。 */
  hello(): void { this.readyState = 1; this.onmessage?.({ data: JSON.stringify({ type: 'hello', protocol: 0 }) }); }
  drop(): void { this.readyState = 3; this.onclose?.(); }
}

const page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
Object.assign(globalThis, { document: page, window: new EventTarget(), location: { protocol: 'http:', host: 'test' }, WebSocket: FakeSocket, fetch: () => Promise.reject(new Error('沒有伺服器')) });
const events = { onOpen() {}, onMessage() {}, onClose() {}, onIncompatible() {} };

function dropWhileHidden(retryHidden: boolean): Connection {
  FakeSocket.made = [];
  page.visibilityState = 'visible';
  const c = new Connection(events, () => 0, retryHidden);
  c.start();
  FakeSocket.made[0]!.hello();
  page.visibilityState = 'hidden';
  FakeSocket.made[0]!.drop();
  return c;
}

test('電腦：在背景時斷線，一分鐘到一分半之間重連；連不上再隔一樣久試，切回前景馬上連', () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const c = dropWhileHidden(true);
  mock.timers.tick(HIDDEN_RETRY_MS - 1);
  assert.equal(FakeSocket.made.length, 1, '一分鐘內不試');
  mock.timers.tick(HIDDEN_RETRY_MS / 2 + 1);
  assert.equal(FakeSocket.made.length, 2);
  FakeSocket.made[1]!.drop();
  mock.timers.tick(HIDDEN_RETRY_MS * 1.5);
  assert.equal(FakeSocket.made.length, 3);
  FakeSocket.made[2]!.drop();
  page.visibilityState = 'visible';
  page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(FakeSocket.made.length, 4, '切回前景馬上連');
  c.stop();
  mock.timers.reset();
});

test('在前景時斷線：一秒到一秒半就重連（電腦、手機一樣）', () => {
  for (const retryHidden of [true, false]) {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    FakeSocket.made = [];
    page.visibilityState = 'visible';
    const c = new Connection(events, () => 0, retryHidden);
    c.start();
    FakeSocket.made[0]!.hello();
    FakeSocket.made[0]!.drop();
    mock.timers.tick(999);
    assert.equal(FakeSocket.made.length, 1);
    mock.timers.tick(502);
    assert.equal(FakeSocket.made.length, 2);
    c.stop();
    mock.timers.reset();
  }
});

test('手機：在背景時斷線不重試，切回前景才連', () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const c = dropWhileHidden(false);
  mock.timers.tick(HIDDEN_RETRY_MS * 10);
  assert.equal(FakeSocket.made.length, 1);
  page.visibilityState = 'visible';
  page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(FakeSocket.made.length, 2);
  c.stop();
  mock.timers.reset();
});
