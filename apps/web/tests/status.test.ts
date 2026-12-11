// 手機頂端一行的連線狀態（docs/plans/ui-design.md〈手機版（談定的樣子）〉頂端一行）：平常不搶眼，斷線一定明顯、不寫舊的時間。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { phoneStatus } from '../src/status.ts';

test('連上、行情正常：小圓點加「即時」與時間', () => {
  assert.deepEqual(phoneStatus({ device: 'open', source: 'connected', market: 'normal' }), { text: '即時', tone: 'ok', clock: true });
  // 伺服器沒回報來源：照樣算正常
  assert.equal(phoneStatus({ device: 'open', source: null, market: null }).tone, 'ok');
});

test('斷線：紅字、不寫時間', () => {
  assert.deepEqual(phoneStatus({ device: 'closed', source: 'connected', market: 'normal' }), { text: '斷線 · 重新連線中', tone: 'bad', clock: false });
  assert.deepEqual(phoneStatus({ device: 'open', source: 'down', market: 'normal' }), { text: '行情斷線 · 重新連線中', tone: 'bad', clock: false });
  assert.equal(phoneStatus({ device: 'open', source: 'connected', market: 'sourceDown' }).tone, 'bad');
});

test('連線中、行情重連中：提醒色、不寫時間', () => {
  assert.deepEqual(phoneStatus({ device: 'connecting', source: null, market: null }), { text: '連線中', tone: 'warn', clock: false });
  assert.deepEqual(phoneStatus({ device: 'open', source: 'reconnecting', market: 'normal' }), { text: '行情重連中', tone: 'warn', clock: false });
});

test('休市、還沒有成交：不搶眼，照樣寫時間', () => {
  assert.deepEqual(phoneStatus({ device: 'open', source: 'connected', market: 'closed' }), { text: '休市', tone: 'quiet', clock: true });
  assert.deepEqual(phoneStatus({ device: 'open', source: 'connected', market: 'unknown' }), { text: '還沒有今天的成交', tone: 'quiet', clock: true });
});
