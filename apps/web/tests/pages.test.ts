// 整頁列在頂端的規矩（src/layout/pages.ts；docs/tasks/trade-analysis.md 第 4 段）。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { COLOR_GROUPS, UNUSED_TOKENS } from '@istock/sdk';
import { listedPages, pageHash, pageOf, trialPages } from '../src/layout/pages.ts';

const page = (id: string, more: { devices?: string[]; hidden?: boolean } = {}) => ({ id, module: `m.${id}`, devices: ['desktop'], ...more });
const now = (form: 'desk' | 'landscape' | 'portrait' | 'phone', hasAccount = true) => ({ form, hasAccount, readsAccount: (m: string) => m === 'm.money' });

test('頂端只列做完的、這種畫面有的；讀帳務的那一頁要伺服器有帳務才列', () => {
  const pages = [page('money'), page('news', { devices: ['desktop', 'tablet', 'phone'] }), page('draft', { hidden: true, devices: ['desktop', 'tablet', 'phone'] })];
  const ids = (...args: Parameters<typeof now>) => listedPages(pages, now(...args)).map((p) => p.id);
  assert.deepEqual(ids('desk'), ['money', 'news']);
  assert.deepEqual(ids('landscape'), ['money', 'news']);
  assert.deepEqual(ids('portrait'), ['news']);
  assert.deepEqual(ids('phone'), ['news']);
  assert.deepEqual(ids('desk', false), ['news']);
});

test('還沒公開的列在設定頁：這種畫面有的、讀得到帳務的才列；一公開就只在頂端，設定頁不再列', () => {
  const pages = [page('money', { hidden: true }), page('news'), page('draft', { hidden: true, devices: ['phone'] })];
  const ids = (list: typeof pages, ...args: Parameters<typeof now>) => trialPages(list, now(...args)).map((p) => p.id);
  assert.deepEqual([ids(pages, 'desk'), ids(pages, 'phone'), ids(pages, 'desk', false)], [['money'], ['draft'], []]);
  const open = pages.map((p) => ({ ...p, hidden: false }));
  assert.deepEqual([ids(open, 'desk'), listedPages(open, now('desk')).map((p) => p.id)], [[], ['money', 'news']]);
});

test('網址認得是哪一頁；看盤與不認得的都不是', () => {
  const pages = [page('money'), page('draft', { hidden: true })];
  for (const p of pages) assert.equal(pageOf(pageHash(p), pages), p);
  for (const hash of ['', '#/', '#/settings', '#/page/', '#/page/nope', 'money']) assert.equal(pageOf(hash, pages), undefined);
});

test('交易分析在第 5 段做完、使用者對過數字（AC-T-17）以前，頂端沒有入口', () => {
  const { provides } = JSON.parse(readFileSync(new URL('../../../modules/trade-analysis/manifest.json', import.meta.url), 'utf8')) as { provides: { pages: { id: string; hidden?: boolean; devices: string[] }[] } };
  assert.deepEqual(provides.pages.map((p) => [p.id, p.hidden, p.devices]), [['trade-analysis', true, ['desktop', 'tablet', 'phone']]]);
  // 入口沒開時，設定頁也不列它的三個顏色（試用期間先不調）。兩邊要一起打開
  assert.deepEqual(UNUSED_TOKENS, COLOR_GROUPS.find((g) => g.title === '交易分析')!.tokens);
});
