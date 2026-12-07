// 設計提案的文字對比（第一批第 2 段第 2 點：對比照 WCAG AA，一般文字 4.5:1）。讀 apps/web/src/styles/themes/proposals.css 的變數，
// 每一套、每一組「字的顏色 × 底色」算對比。預設的樣子（tokens.css）是骨架原本的顏色，第 2 段要求畫面不變，第 5 段套用時一起量。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const CSS = readFileSync(new URL('../src/styles/themes/proposals.css', import.meta.url), 'utf8');

/** 每一套主題的變數（只收寫成 # 色碼的）。 */
function themes(): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const m of CSS.matchAll(/\[data-theme="([^"]+)"\]\s*\{([^}]*)\}/g)) {
    const vars = new Map<string, string>();
    for (const v of m[2]!.matchAll(/(--[a-z-]+):\s*(#[0-9a-f]{6})\s*;/gi)) vars.set(v[1]!, v[2]!.toLowerCase());
    out.set(m[1]!, vars);
  }
  return out;
}

function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}
function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

const TEXTS = ['--text', '--muted', '--up', '--down', '--flat', '--stale', '--accent', '--warn'];
const BACKS = ['--bg', '--panel', '--control-bg', '--selected-bg'];
const PAIRS: [string, string][] = [
  ...TEXTS.flatMap((t) => BACKS.map((b) => [t, b] as [string, string])),
  ['--text-strong', '--control-bg'], ['--on-danger', '--danger-bg'], ['--on-limit', '--limit-up'], ['--on-limit', '--limit-down'], ['--chart-text', '--chart-bg'],
];

test('對比的算法：已知的例子（黑白 21:1、同色 1:1、#767676 對白約 4.54）', () => {
  assert.equal(Math.round(contrast('#000000', '#ffffff') * 100) / 100, 21);
  assert.equal(contrast('#123456', '#123456'), 1);
  assert.equal(Math.round(contrast('#767676', '#ffffff') * 100) / 100, 4.54);
});

test('三套提案的深色、淺色：每一組字的顏色 × 底色都過 4.5:1', () => {
  const all = themes();
  assert.deepEqual([...all.keys()].sort(), ['a-dark', 'a-light', 'b-dark', 'b-light', 'c-dark', 'c-light']);
  const failed: string[] = [];
  for (const [theme, vars] of all) {
    for (const [fg, bg] of PAIRS) {
      const a = vars.get(fg), b = vars.get(bg);
      assert.ok(a && b, `${theme} 缺 ${fg} 或 ${bg}`);
      const r = contrast(a, b);
      if (r < 4.5) failed.push(`${theme} ${fg}/${bg} ${r.toFixed(2)}`);
    }
  }
  assert.deepEqual(failed, []);
});
