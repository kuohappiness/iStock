// 習慣頁的走勢圖。每一段的走勢分好幾次問：全部到齊才畫，不會拿一部分的當成全部（docs/tasks/trade-analysis.md 3.10）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ANALYSIS_MAX_PATHS } from '@istock/sdk';
import type { EpisodeRow } from '@istock/sdk';
import type { Env } from '../src/env.ts';
import { limits } from '../src/views/habits.ts';
import { collect } from '../src/views/rows.ts';

const list = Array.from({ length: ANALYSIS_MAX_PATHS * 2 + 1 }, (_, id) => ({ id })) as EpisodeRow[];
type Got = { value?: Record<number, number[]>; error?: string };
function env(answer: (ids: number[]) => Got, fresh = true): { env: Env; asked: number[] } {
  const asked: number[] = [];
  const get = (_: string, { ids }: { ids: number[] }): Got => { asked.push(ids.length); return answer(ids); };
  return { env: { fresh, store: { get } } as unknown as Env, asked };
}
const full = (ids: number[]): Got => ({ value: Object.fromEntries(ids.map((id) => [id, [0, id]])) });

test('一次不超過上限，到齊了合成一份', () => {
  const x = env(full);
  const got = collect(x.env, 'paths', list);
  assert.deepEqual(x.asked, [ANALYSIS_MAX_PATHS, ANALYSIS_MAX_PATHS, 1]);
  assert.equal(Object.keys(got.value!).length, list.length);
  assert.deepEqual(got.value![list.length - 1], [0, list.length - 1]);
});
test('有一份還沒到就先等，每一份都已經去問了；有一份沒查成就說', () => {
  const x = env((ids) => (ids.includes(0) ? {} : full(ids)));
  assert.deepEqual(collect(x.env, 'paths', list), {});
  assert.equal(x.asked.length, 3);
  assert.deepEqual(collect(env((ids) => (ids.length === 1 ? { error: 'failed' } : full(ids))).env, 'afterPaths', list), { error: 'failed' });
});
test('伺服器換了新的一份、還沒拿到之前不問：段的 id 已經不能用', () => {
  const x = env(full, false);
  assert.deepEqual(collect(x.env, 'paths', list), {});
  assert.deepEqual(x.asked, []);
});

test('圖的上下界：極端的幾條細線超出去沒關係，平均線一定整條放得下', () => {
  const lines = [...Array.from({ length: 300 }, () => [0, 0.02, -0.02]), [0, 0.9], [0, -0.9]];
  const [low, high] = limits(lines, []);
  assert.ok(high < 0.05 && low > -0.05, `${low}、${high}`);
  const wide = limits(lines, [{ line: [0, 0.6] }, { line: [0, -0.4] }]);
  assert.ok(wide[1] > 0.6 && wide[0] < -0.4 && wide[1] < 0.7, `${wide}`);
});
