// 交易分析畫面自己算的那幾條線，和計算套件的一樣（docs/tasks/trade-analysis.md 3.5）：模組不能引用計算套件，所以在這裡比。
// 交易是計算套件的虛構樣本。格子上的字看不看得清楚（AC-T-15）也在這裡：要拿內建的主題算。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseColor } from '@istock/sdk';
import type { Rgba } from '@istock/sdk';
import { analyze } from '../../../packages/trade-analysis/src/index.ts';
import { makeSample } from '../../../packages/trade-analysis/src/sample.ts';
import { against, dailyOf, fallsOf, inkOn, lowest, rollingAcross, rollingOf, strength } from '../../../modules/trade-analysis/src/core.ts';
import { breakdown, holds, swings } from '../../../modules/trade-analysis/src/figures.ts';
import { collectThemes, computeTokens, DEFAULT_APPEARANCE } from '../src/appearance.ts';

const near = (a: number | null, b: number | null, what: string) => { if (a === null || b === null) assert.equal(a, b, what); else assert.ok(Math.abs(a - b) < 1e-5, `${what}：${a}、${b}`); };
const analysis = analyze(makeSample({ seed: 3, days: 560, instruments: 8, accounts: 1, activity: 0.12 }).input);

test('回撤的線：最深的那一點就是套件算的最大回撤', () => {
  for (const ask of [{ selection: 'all' as const }, { selection: 'all' as const, from: '2025-01-01', to: '2025-12-31' }]) {
    const r = analysis.report(ask);
    const line = fallsOf(r.curve.own);
    assert.ok(r.drawdown.max.value! > 0);
    near(-lowest(line), r.drawdown.max.value, '最大回撤');
    near(line[r.curve.days.indexOf(r.drawdown.top[0]!.trough)]!, -r.drawdown.top[0]!.depth, '最低點那天');
  }
  assert.deepEqual(fallsOf([null, 0.1, -0.12, 0.1, 0.21]).map((v) => v === null ? null : Math.round(v * 1e4) / 1e4), [null, 0, -0.2, 0, 0]);
  assert.ok(Math.abs(fallsOf([-0.1])[0]! + 0.1) < 1e-12, '第一天就賠：起點也算高點');
});

test('滾動波動率：和套件的每一天都一樣；接上前一年，今年第一天就有', () => {
  const whole = analysis.report({ selection: 'all' });
  const mine = rollingOf(dailyOf(whole.curve.own));
  assert.equal(mine.filter((v) => v !== null).length > 200, true);
  whole.returns.rolling.forEach((v, i) => near(mine[i]!, v, whole.curve.days[i]!));
  const [a, b] = [analysis.report({ selection: 'all', from: '2024-01-01', to: '2024-12-31' }), analysis.report({ selection: 'all', from: '2025-01-01', to: '2025-12-31' })];
  const across = rollingAcross(a.curve.own, b.curve.own);
  assert.equal(across.length, b.curve.days.length);
  const at = whole.curve.days.indexOf(b.curve.days[0]!);
  across.forEach((v, i) => near(v, whole.returns.rolling[at + i]!, b.curve.days[i]!));
  assert.equal(rollingAcross([], b.curve.own)[0], null);
});

test('AC-T-15 深淺的格子：內建的每個主題、漲跌對調，每一種深淺上面的字都看得清楚', () => {
  const pro = JSON.parse(readFileSync(new URL('../../../modules/theme-pro/manifest.json', import.meta.url), 'utf8')) as Parameters<typeof collectThemes>[0] extends Iterable<infer T> ? T : never;
  const themes = collectThemes([pro]);
  assert.ok(themes.length >= 2);
  let cells = 0;
  for (const theme of themes) for (const swap of [false, true]) {
    const tokens = computeTokens(theme, { ...DEFAULT_APPEARANCE, swap });
    const color = (name: string): Rgba => parseColor(tokens[name as keyof typeof tokens]!)!;
    for (const tone of ['--up', '--down']) for (let size = 0; size <= 1; size += 0.02) {
      const { ratio } = inkOn(color(tone), color('--panel'), strength(size), [color('--text-strong'), color('--bg')]);
      assert.ok(ratio >= 4.5, `${theme.id} ${tone} 深淺 ${strength(size)}%：${ratio.toFixed(2)}`);
      cells++;
    }
  }
  assert.ok(cells >= 400);
});

test('損益拆解：賺的扣掉賠的再扣費用，等於上面的總損益；換期間、換範圍、填了折扣都一樣', () => {
  const input = makeSample({ seed: 3, days: 560, instruments: 8, accounts: 2, activity: 0.12 }).input;
  const plans = [{ account: input.openLots[0]!.account, discount: 0.6, minFee: 20, from: input.days[0]!, basis: 'list' as const }];
  for (const a of [analysis, analyze(input), analyze({ ...input, feePlans: plans })]) for (const ask of [{ selection: 'all' as const }, { selection: 'trade' as const }, { selection: 'all' as const, from: '2025-01-01', to: '2025-06-30' }]) {
    const r = a.report(ask);
    const b = breakdown(r);
    assert.ok(b.wins > 0 && b.losses < 0 && b.costs < 0);
    near(b.wins + b.losses + b.costs, b.total, '加起來');
    near(b.total, r.totals.pnl, '總損益');
    // 下面那張表照是什麼錢分，也加到同一個數字
    const { costs: k, totals: t } = r;
    near(k.priceGain + t.dividends - k.fee - k.tax - k.interest - k.borrowFee - k.unsplit + t.coarse.pnl, t.pnl, '照是什麼錢分');
    near(r.months.reduce((n, m) => n + m.costs, 0), k.total, '每月費用加起來');
  }
});

test('習慣的分組與途中最多賺賠：和套件的段數、每一段的數字對得起來', () => {
  const { episodes: e } = analysis.report({ selection: 'trade' });
  // 送到裝置的那一份只有次數（packages/model/src/analysis.ts）
  const list = e.list.map((x) => ({ ...x, trips: x.trips.length }));
  const groups = holds(list);
  assert.equal(groups.reduce((n, g) => n + g.count, 0), e.stats.count);
  near(groups.reduce((n, g) => n + g.pnl, 0), e.list.reduce((n, x) => n + x.pnl, 0), '合計');
  const x = swings(list);
  // 走勢的最高最低就是那一段的途中最多賺賠
  const held = e.list.filter((k) => k.tradingDays > 0);
  assert.equal(x.count, held.length);
  const paths = held.map((k) => analysis.path(k.id)!);
  const middle = (v: number[]) => { v.sort((a, b) => a - b); return v.length % 2 ? v[(v.length - 1) / 2]! : (v[v.length / 2 - 1]! + v[v.length / 2]!) / 2; };
  near(x.mfe.value, middle(paths.map((p) => Math.max(0, ...p))), 'MFE');
  near(x.mae.value, middle(paths.map((p) => Math.min(0, ...p))), 'MAE');
});

test('和大盤比的數字：只差最後幾天的寫大盤到哪一天，整條都沒有的寫沒有資料，別的原因照寫', () => {
  const days = ['2025-12-29', '2025-12-30', '2025-12-31'] as never;
  const say = (market: (number | null)[], f: Parameters<typeof against>[0] = { value: null, why: 'noIndex' }) => { const x = against(f, { days, market }, String, '和大盤同期相比'); return [x.text, x.note]; };
  assert.deepEqual(say([0.01, 0.02, null]), ['—', '大盤只到 12/30，先不比']);
  assert.deepEqual(say([0.01, null, null]), ['—', '大盤只到 12/29，先不比']);
  const none = ['—', '這段期間還沒有大盤的資料'];
  assert.deepEqual([say([null, null, null]), say([null, 0.01, 0.02])], [none, none]);
  assert.match(against({ value: null, why: 'noIndex' }, { days: ['2024-12-31', '2025-01-02'] as never, market: [0.01, null] }, String).note, /只到 2024\/12\/31/, '不同年的寫年份');
  assert.deepEqual(say([0.01, null, null], { value: null, why: 'few' }), ['樣本不夠', '滿 60 個交易日才算']);
  assert.deepEqual(say([0.01, 0.02, 0.03], { value: 0.5 }), ['0.5', '和大盤同期相比']);
});
