// 頂端一行的連線狀態（docs/plans/ui-design.md〈手機版（談定的樣子）〉頂端一行）：平常不搶眼，斷線一定明顯、不寫舊的時間。
// 電腦版用同一份資料（docs/tasks/desktop-layout.md DL-2-2）：寫法一樣，只差正常時寫「即時連線」。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ConnectionState } from '@istock/sdk';
import { topStatus } from '../src/status.ts';
import type { TopStatus } from '../src/status.ts';

/** 每一種狀態在手機上的寫法（預期值照〈手機版（談定的樣子）〉）。 */
const CASES: [string, ConnectionState, TopStatus][] = [
  ['連上、行情正常', { device: 'open', source: 'connected', market: 'normal' }, { text: '即時', tone: 'ok', clock: true }],
  ['伺服器沒回報來源：照樣算正常', { device: 'open', source: null, market: null }, { text: '即時', tone: 'ok', clock: true }],
  ['斷線', { device: 'closed', source: 'connected', market: 'normal' }, { text: '斷線 · 重新連線中', tone: 'bad', clock: false }],
  ['行情來源斷線', { device: 'open', source: 'down', market: 'normal' }, { text: '行情斷線 · 重新連線中', tone: 'bad', clock: false }],
  ['伺服器沒有啟動來源：寫代碼，不寫「重新連線中」', { device: 'open', source: 'down', market: 'sourceDown', sourceBlocked: 'VAULT_KEY_MISSING' }, { text: '行情沒有啟動 · VAULT_KEY_MISSING', tone: 'bad', clock: false }],
  ['伺服器沒有啟動來源、裝置也斷線：先說斷線', { device: 'closed', source: 'down', market: 'sourceDown', sourceBlocked: 'VAULT_KEY_MISSING' }, { text: '斷線 · 重新連線中', tone: 'bad', clock: false }],
  ['市場說來源斷了', { device: 'open', source: 'connected', market: 'sourceDown' }, { text: '行情斷線 · 重新連線中', tone: 'bad', clock: false }],
  ['連線中', { device: 'connecting', source: null, market: null }, { text: '連線中', tone: 'warn', clock: false }],
  ['行情重連中', { device: 'open', source: 'reconnecting', market: 'normal' }, { text: '行情重連中', tone: 'warn', clock: false }],
  ['休市', { device: 'open', source: 'connected', market: 'closed' }, { text: '休市', tone: 'quiet', clock: true }],
  ['還沒有成交', { device: 'open', source: 'connected', market: 'unknown' }, { text: '還沒有今天的成交', tone: 'quiet', clock: true }],
];

test('手機：斷線紅字不寫時間、連線中提醒色、休市不搶眼照樣寫時間、正常寫「即時」', () => {
  for (const [name, state, want] of CASES) assert.deepEqual(topStatus(state), want, name);
});

test('DL-2-2 電腦版：斷線、休市的寫法和手機一樣（同一份資料），只有正常時寫「即時連線」', () => {
  for (const [name, state, want] of CASES) {
    assert.deepEqual(topStatus(state, true), want.tone === 'ok' ? { ...want, text: '即時連線' } : want, name);
  }
});

test('台股休市、正在看的那一檔的市場開著：寫那一段的名稱（週五的夜盤開到週六早上）；平常、斷線時照舊', () => {
  assert.deepEqual(topStatus({ device: 'open', source: 'connected', market: 'closed' }, true, '夜盤'), { text: '夜盤', tone: 'ok', clock: true });
  for (const [name, state, want] of CASES) if (name !== '休市') assert.deepEqual(topStatus(state, false, '夜盤'), want, name);
});
