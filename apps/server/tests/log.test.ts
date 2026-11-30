// 3-10 log：假的保管處裡的金鑰（原樣、「金鑰:密鑰」接在一起、base64、網址編碼）、金鑰樣式的字串、價格與數量、推播的端點，
// 走過錯誤的路徑之後，log 檔裡都找不到（docs/tasks/skeleton.md 3a 第 7 點）。假的金鑰在執行時拼出來，repo 裡沒有長得像金鑰的字串。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addDays, localTextToMicros } from '@istock/model';
import { createLogger, logFileName } from '../src/core/log.ts';

const NOW = localTextToMicros('2026-12-01T10:00:00', 'TWSE');

function tempDir(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'istock-log-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('3-10 保管處的值、接起來的寫法、base64、網址編碼、金鑰樣式、價格與數量、推播的端點都不進 log', async (t) => {
  const dir = tempDir(t);
  const apiKey = ['Fk', 'Q7', 'mX', '2v', 'Lp', '9w', 'Rz', '4T'].join('');
  const secret = ['s+', 'Q/', '8k', '=n', 'Y3', 'b?', 'Jw', '&5'].join('');
  const pair = `${apiKey}:${secret}`;
  const shaped = ['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
  const endpoint = ['https://', 'push.example.invalid', '/send/', 'abc123'].join('');
  const logger = createLogger({ dir, now: () => NOW, secrets: () => [apiKey, secret] });
  const error = Object.assign(new Error(`login failed: ${pair} base64 ${Buffer.from(pair).toString('base64')} url ${encodeURIComponent(secret)} token ${shaped} at ${endpoint}?k=${apiKey}`), { code: 'EAUTH' });
  logger.error('source.login-failed', error, {
    price: 98765, size: 43210, bidPrice: 98760, volume: 55555,
    endpoint, headers: { authorization: `Basic ${Buffer.from(pair).toString('base64')}` },
    detail: `price=98765 size 43210 key ${Buffer.from(apiKey).toString('base64url')} raw ${secret}`,
    request: { path: `/api/v1/data?apiKey=${encodeURIComponent(apiKey)}` },
  });
  logger.warn('bad event name with spaces', { note: 'x' });
  await logger.close();
  const text = readFileSync(join(dir, logFileName(NOW)), 'utf8');
  const forbidden = [
    apiKey, secret, pair, encodeURIComponent(secret), encodeURIComponent(apiKey),
    Buffer.from(pair).toString('base64'), Buffer.from(apiKey).toString('base64url'), Buffer.from(secret).toString('base64'),
    shaped, endpoint, 'push.example.invalid', '98765', '43210', '98760', '55555',
  ];
  for (const value of forbidden) assert.ok(!text.includes(value), `log 裡有不該有的：${value.slice(0, 3)}…`);
  const lines = text.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(lines.length, 2);
  assert.equal(lines[0]!.event, 'source.login-failed');
  assert.equal(lines[0]!.level, 'error');
  assert.deepEqual(Object.keys(lines[0]!.error as object), ['name', 'code', 'message'], '錯誤不記堆疊');
  assert.equal(lines[1]!.event, 'invalid-event', '事件名稱不接受外面來的文字');
});

test('log 一天一個檔，留 14 天', async (t) => {
  const dir = tempDir(t);
  const old = join(dir, `istock-${addDays('2026-12-01', -14)}.log`);
  const kept = join(dir, `istock-${addDays('2026-12-01', -13)}.log`);
  writeFileSync(old, '{}\n');
  writeFileSync(kept, '{}\n');
  const logger = createLogger({ dir, now: () => NOW });
  logger.info('core.start', { bootId: 'abcd' });
  await logger.close();
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(kept), true);
  assert.equal(existsSync(join(dir, 'istock-2026-12-01.log')), true);
});
