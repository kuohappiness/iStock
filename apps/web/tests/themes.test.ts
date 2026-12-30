// 主題與自訂外觀（docs/tasks/first-release-batch1.md 第 5 段）：內建主題的文字對比（WCAG AA，含閃色最濃那一刻的字）、
// tokens.css 的預設和內建主題對得上、模組提供的主題、存檔壞掉時丟掉壞的那幾項（B1-5-2 的計算部分）、漲跌對調（B1-5-3 的計算部分）。
// 畫面上的部分（設定頁、K 線圖、重新整理）在 apps/web/e2e/styles.e2e.ts。
// 對比用 Node 直接算模組說明書裡的值：和瀏覽器拿到的是同一份（theme.ts 用 setProperty 原樣設上去），不必開瀏覽器。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { contrast, contrastProblems, parseColor, REQUIRED_COLORS, THEME_TOKENS, TOKEN_DEFAULTS, tokenValueOk, UP_DOWN_PAIRS } from '@istock/sdk';
import type { ThemeToken } from '@istock/sdk';
import { collectThemes, computeTokens, DEFAULT_APPEARANCE, DEFAULT_DARK, DEFAULT_LIGHT, joinColor, parseAppearance, pickTheme, splitColor, storedToken } from '../src/appearance.ts';
import type { Appearance } from '../src/appearance.ts';

const PRO = JSON.parse(readFileSync(new URL('../../../modules/theme-pro/manifest.json', import.meta.url), 'utf8'));
const TOKENS_CSS = readFileSync(new URL('../src/styles/tokens.css', import.meta.url), 'utf8');
const builtIn = () => collectThemes([PRO]);
const look = (change: Partial<Appearance> = {}): Appearance => ({ ...DEFAULT_APPEARANCE, colors: {}, ...change });
const hex = (h: string) => parseColor(h)!;

test('對比的算法：已知的例子（黑白 21:1、同色 1:1、#767676 對白約 4.54）', () => {
  assert.equal(Math.round(contrast(hex('#000000'), hex('#ffffff')) * 100) / 100, 21);
  assert.equal(contrast(hex('#123456'), hex('#123456')), 1);
  assert.equal(Math.round(contrast(hex('#767676'), hex('#ffffff')) * 100) / 100, 4.54);
});

test('內建主題（沉穩、標準）的深色、淺色：每一組字 × 底都過 4.5:1，含閃色最濃那一刻的字（疊在面板與選取的列上）', () => {
  const themes = builtIn();
  // 沉穩排前面、是預設（草稿 P10，使用者 2026-12-15）；標準＝原本的鮮紅鮮綠
  assert.deepEqual(themes.map((t) => t.id), [DEFAULT_DARK, DEFAULT_LIGHT, 'istock.theme-pro/dark', 'istock.theme-pro/light']);
  assert.deepEqual([DEFAULT_DARK, DEFAULT_LIGHT], ['istock.theme-pro/calm-dark', 'istock.theme-pro/calm-light']);
  for (const t of themes) {
    const values = computeTokens(t, look());
    assert.deepEqual(contrastProblems(values).map((p) => `${p.pair.text}/${p.pair.back} ${p.ratio.toFixed(2)}`), [], t.id);
  }
  // 第 2 段的查核手算的那一組（漲色的字在閃色上約 3.9:1）：現在閃色上的字用 --on-flash，那一組照樣量得到
  const dark = computeTokens(themes.find((t) => t.id === 'istock.theme-pro/dark')!, look());
  assert.ok(contrastProblems({ ...dark, '--on-flash': dark['--up'] }).some((p) => p.pair.text === '--on-flash' && p.pair.back === '--flash-up' && Math.abs(p.ratio - 3.9) < 0.1));
});

test('漲跌對調之後一樣過 4.5:1；每一組字與底在對比的清單裡都量得到（讀不懂的值不會被當成通過）', () => {
  for (const t of builtIn()) assert.deepEqual(contrastProblems(computeTokens(t, look({ swap: true }))), [], t.id);
  for (const t of builtIn()) for (const c of REQUIRED_COLORS) assert.ok(parseColor(t.tokens[c]!), `${t.id} ${c} 讀得懂`);
});

test('tokens.css 的預設 = 內建的深色主題的顏色 + TOKEN_DEFAULTS；宣告的變數就是 THEME_TOKENS 加上兩個不給主題改的', () => {
  const root = /:root\s*\{([\s\S]*?)\n\}/.exec(TOKENS_CSS)![1]!.replace(/\/\*[\s\S]*?\*\//g, '');
  const declared = new Map([...root.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
  assert.deepEqual([...declared.keys()].sort(), [...Object.keys(THEME_TOKENS), '--backdrop', '--fs-touch-input'].sort());
  const dark = builtIn()[0]!;
  for (const t of Object.keys(THEME_TOKENS) as ThemeToken[]) assert.equal(declared.get(t), dark.tokens[t] ?? TOKEN_DEFAULTS[t], t);
  assert.match(root, /color-scheme:\s*dark;/);
  // 系統是淺色時的那一段：就是內建的淺色主題的顏色（程式跑起來之前不會先黑一下）
  const lightBlock = /@media \(prefers-color-scheme: light\)\s*\{\s*:root\s*\{([\s\S]*?)\}\s*\}/.exec(TOKENS_CSS)![1]!;
  const light = new Map([...lightBlock.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
  assert.deepEqual(Object.fromEntries(light), builtIn()[1]!.tokens);
  assert.match(lightBlock, /color-scheme:\s*light;/);
});

test('AC-T-15 交易分析的三個顏色是選填：主題沒寫照收，用重點色、次要文字、第一條均線；三條線和面板底色至少 3:1，低了會列出來', () => {
  for (const t of builtIn()) {
    assert.ok(!Object.keys(t.tokens).some((k) => k.startsWith('--analysis-')), `${t.id} 沒有寫`);
    const values = computeTokens(t, look());
    assert.deepEqual([values['--analysis-own'], values['--analysis-market'], values['--analysis-dividend']], [values['--accent'], values['--muted'], values['--chart-ma']]);
    // 3 到 4.5 之間的線可以、一樣深的字不行
    const same = { ...values, '--analysis-own': values['--panel'] };
    assert.deepEqual(contrastProblems(same).map((p) => [p.pair.text, p.pair.back, p.pair.line, p.ratio]), [['--analysis-own', '--panel', true, 1]]);
  }
  const grey = { '--panel': '#ffffff', '--text': '#808080', '--analysis-own': '#808080' };
  assert.deepEqual(contrastProblems(grey).map((p) => p.pair.text), ['--text']);
  // 自訂的顏色存得住；對調漲跌不影響這三個
  const mine = parseAppearance(JSON.stringify(look({ colors: { [DEFAULT_DARK]: { '--analysis-own': '#112233' } }, swap: true }))).value;
  assert.equal(computeTokens(builtIn()[0]!, mine)['--analysis-own'], '#112233');
});

test('模組提供的主題：多一個模組就多一套（核心不用改）；壞的值丟掉、缺顏色的整套不收、伺服器的模組不算', () => {
  const extra = {
    id: 'test.theme-sea', runsOn: ['device'],
    provides: { themes: [
      { id: 'night', title: '海（深色）', scheme: 'dark' as const, tokens: { ...builtIn()[0]!.tokens, '--bg': '#001020', '--fs-base': '14px', '--nope': '#fff', '--fs-sm': 'url(x)' } },
      { id: 'broken', title: '壞顏色', scheme: 'dark' as const, tokens: { ...builtIn()[0]!.tokens, '--up': 'url(x)' } },
      { id: 'half', title: '少顏色', scheme: 'light' as const, tokens: { '--bg': '#ffffff' } },
    ] },
  };
  const server = { ...extra, id: 'test.server', runsOn: ['server'] };
  const themes = collectThemes([extra, PRO, server]);
  assert.deepEqual(themes.map((t) => t.id), [DEFAULT_DARK, DEFAULT_LIGHT, 'istock.theme-pro/dark', 'istock.theme-pro/light', 'test.theme-sea/night'], '內建的排前面；少顏色的、顏色寫法不對的（等於少一個顏色）、伺服器的不收');
  const sea = themes[4]!;
  assert.equal(sea.tokens['--bg'], '#001020');
  assert.equal(sea.tokens['--nope'], undefined);
  assert.equal(sea.tokens['--fs-sm'], undefined, '寫法不對的丟掉（用預設）');
  // 選了生效：深色用海
  const a = look({ mode: 'dark', dark: 'test.theme-sea/night' });
  assert.equal(pickTheme(themes, a, false).id, 'test.theme-sea/night');
  assert.equal(computeTokens(pickTheme(themes, a, false), a)['--fs-base'], '14px');
  // 選的主題拿掉了：回到內建的
  assert.equal(pickTheme(builtIn(), a, false).id, DEFAULT_DARK);
});

test('跟著系統：系統深色用深色的主題、淺色用淺色的；固定深色、淺色不看系統', () => {
  const themes = builtIn();
  assert.equal(pickTheme(themes, look(), true).id, DEFAULT_DARK);
  assert.equal(pickTheme(themes, look(), false).id, DEFAULT_LIGHT);
  assert.equal(pickTheme(themes, look({ mode: 'dark' }), false).id, DEFAULT_DARK);
  assert.equal(pickTheme(themes, look({ mode: 'light' }), true).id, DEFAULT_LIGHT);
});

test('B1-5-2（計算）：存檔被改壞，壞的那幾項丟掉、其他照用，數得出丟了幾項', () => {
  const raw = JSON.stringify({
    mode: 'light', scale: 1.2, swap: 'yes', density: 9, fontUi: 'comic', extra: 1,
    colors: {
      [DEFAULT_DARK]: { '--up': '#00ff00', '--down': 'not-a-color', '--bg': 'red;}body{display:none', '--text': 'url(https://example.invalid/x)', '--nope': '#fff', '--fs-base': '40px' },
      'bad id!': { '--up': '#fff' },
    },
  });
  const isColor = (v: string) => v !== 'not-a-color';
  const { value, dropped } = parseAppearance(raw, isColor);
  assert.equal(value.mode, 'light');
  assert.equal(value.scale, 1.2);
  assert.equal(value.swap, false);
  assert.equal(value.density, 1);
  assert.equal(value.fontUi, 'theme');
  assert.deepEqual(value.colors, { [DEFAULT_DARK]: { '--up': '#00ff00' } });
  // swap、density、fontUi、extra；--down、--bg、--text、--nope、--fs-base；bad id!
  assert.equal(dropped, 10);
  // 整份不是 JSON、不是物件：全部用預設，算丟了 1 項
  for (const bad of ['{not json', '[1,2]', '"x"', 'null']) {
    const r = parseAppearance(bad);
    assert.deepEqual(r.value, look(), bad);
    assert.equal(r.dropped, 1, bad);
  }
  assert.deepEqual(parseAppearance(null), { value: look(), dropped: 0 });
  // 自訂的顏色不收 var()：指到自己、漲跌互指會在瀏覽器裡失效（第二輪審查的小 2）
  const loop = parseAppearance(JSON.stringify({ colors: { [DEFAULT_DARK]: { '--bg': 'var(--bg)', '--up': 'var(--down)', '--down': 'var(--up)', '--text': '#ffffff' } } }), () => true);
  assert.deepEqual(loop.value.colors, { [DEFAULT_DARK]: { '--text': '#ffffff' } });
  assert.equal(loop.dropped, 3);
});

test('「沉穩」之前存的外觀（沒有 ver）：存著的標準換成沉穩，在標準上調過顏色的留著；之後存的照選的', () => {
  const old = parseAppearance(JSON.stringify({ mode: 'dark', dark: 'istock.theme-pro/dark', light: 'istock.theme-pro/light', scale: 1.1, colors: {} }));
  assert.equal(old.value.dark, DEFAULT_DARK);
  assert.equal(old.value.light, DEFAULT_LIGHT);
  assert.equal(old.value.scale, 1.1);
  assert.equal(old.value.ver, 2);
  assert.equal(old.dropped, 0);
  const tuned = parseAppearance(JSON.stringify({ dark: 'istock.theme-pro/dark', light: 'istock.theme-pro/light', colors: { 'istock.theme-pro/dark': { '--up': '#ff0000' } } }));
  assert.equal(tuned.value.dark, 'istock.theme-pro/dark');
  assert.equal(tuned.value.light, DEFAULT_LIGHT);
  // 有 ver 的（選了標準之後存的）照選的
  const chosen = parseAppearance(JSON.stringify({ dark: 'istock.theme-pro/dark', light: 'istock.theme-pro/light', ver: 2 }));
  assert.equal(chosen.value.dark, 'istock.theme-pro/dark');
  assert.equal(chosen.value.light, 'istock.theme-pro/light');
});

test('值的寫法：帶 ;、{、url( 這類的一律不收；每一種變數只收自己那一種', () => {
  for (const v of ['#fff', '#ff4040', '#ff404080', 'rgba(255, 64, 64, 0.3)', 'rgb(1 2 3 / 50%)', 'rgb(1, 2, 3)', 'rgba(1,2,3,.5)', 'rgb(1 2 3)', 'transparent', 'var(--up)']) assert.ok(tokenValueOk('color', v), v);
  for (const v of ['red;', 'url(x)', 'rgb(calc(1) 2 3)', '#ggg', 'var(--fs-base)', 'var(--nope)', 'expression(1)', '#fff}body{', '<b>', 'image(x)', '#fff !important',
    // 對比與取色器讀不懂的寫法也不收（審查 M3、小 1）
    'hsl(120deg 50% 50%)', 'rgb()', 'rgb(,,,)', 'rgb(1 2)', 'rgb(999 0 0)', 'rgb(1 2 3 / 2)', 'rgb(1 2 3, 0.5)', 'rgb(1, 2, 3 / 0.5)', 'rgb(1, 2 3)', 'color(srgb 1 0 0)', 'red', 'var(--up, red)']) assert.ok(!tokenValueOk('color', v), v);
  assert.ok(tokenValueOk('length', '13px'));
  assert.ok(!tokenValueOk('length', '13em'));
  assert.ok(tokenValueOk('time', '0.4s') && tokenValueOk('time', '0s') && tokenValueOk('time', '300ms'));
  assert.ok(!tokenValueOk('time', '60s'));
  assert.ok(tokenValueOk('font', TOKEN_DEFAULTS['--font-ui']!));
  assert.ok(!tokenValueOk('font', 'x; color: red'));
  assert.ok(tokenValueOk('weight', '600') && !tokenValueOk('weight', '650'));
});

test('B1-5-3（計算）：漲跌對調換掉每一組，再對調一次回到原樣；對調時改「漲」存到原本的「跌」', () => {
  const t = builtIn()[0]!;
  const base = computeTokens(t, look());
  const swapped = computeTokens(t, look({ swap: true }));
  for (const [x, y] of UP_DOWN_PAIRS) { assert.equal(swapped[x], base[y], x); assert.equal(swapped[y], base[x], y); }
  assert.deepEqual(computeTokens(t, look({ swap: false })), base);
  assert.equal(storedToken({ swap: true }, '--up'), '--down');
  assert.equal(storedToken({ swap: true }, '--chart-volume-down'), '--chart-volume-up');
  assert.equal(storedToken({ swap: true }, '--text'), '--text');
  assert.equal(storedToken({ swap: false }, '--up'), '--up');
  const custom = computeTokens(t, look({ swap: true, colors: { [t.id]: { '--down': '#0000ff' } } }));
  assert.equal(custom['--up'], '#0000ff', '畫面上的漲是改過的顏色');
});

test('字級、疏密、圓角、閃色、字型：整體縮放每一種字級，價格另外設；觸控輸入框的字級不在裡面', () => {
  const t = builtIn()[0]!;
  const v = computeTokens(t, look({ scale: 1.3, density: 2, radius: 6, flash: 0, fontUi: 'mono', fontNum: 'system' }));
  assert.equal(v['--fs-base'], '17px');
  assert.equal(v['--fs-sm'], '15.5px');
  assert.equal(v['--chart-font-size'], '15.5px');
  assert.equal(v['--fs-price'], '34px');
  assert.equal(computeTokens(t, look({ scale: 1.3, price: 40 }))['--fs-price'], '40px');
  assert.equal(v['--cell-pad-y'], '6px');
  assert.equal(v['--radius-sm'], '6px');
  assert.equal(v['--radius-md'], '8px');
  assert.equal(v['--flash-duration'], '0s');
  assert.equal(v['--font-ui'], TOKEN_DEFAULTS['--font-num']);
  assert.equal(v['--font-num'], TOKEN_DEFAULTS['--font-num'], '數字「和介面一樣」：介面選了等寬，數字也是等寬（寫成實際的字型，不用 var()）');
  assert.ok(!('--fs-touch-input' in v));
  for (const [name, value] of Object.entries(v)) assert.ok(tokenValueOk(THEME_TOKENS[name as ThemeToken], value), `${name}: ${value}`);
});

test('取色器：#rrggbb 加透明度合成 #rrggbbaa，拆回來一樣', () => {
  assert.equal(joinColor('#FF4040', 1), '#ff4040');
  assert.equal(joinColor('#ff4040', 0.3), '#ff40404d');
  assert.equal(joinColor('red', 1), undefined);
  assert.deepEqual(splitColor(parseColor('#ff40404d')), { hex: '#ff4040', alpha: 0.3 });
  assert.deepEqual(splitColor(parseColor('rgba(255, 64, 64, 0.3)')), { hex: '#ff4040', alpha: 0.3 });
  assert.deepEqual(splitColor(undefined), { hex: '#000000', alpha: 1 });
});

test('主題用 var() 指到成對的漲跌變數：漲跌對調照樣全部換過來（審查 M2）；字型互指不會繞圈（小 1）', () => {
  const base = builtIn()[0]!;
  const t = { ...base, id: 'test.var/dark', tokens: { ...base.tokens, '--chart-up': 'var(--up)', '--chart-down': 'var(--down)', '--limit-up': 'var(--up)', '--font-ui': 'var(--font-num)' } };
  const plain = computeTokens(t, look());
  assert.equal(plain['--chart-up'], base.tokens['--up'], '顏色的 var() 換成實際的值');
  const swapped = computeTokens(t, look({ swap: true }));
  assert.equal(swapped['--up'], base.tokens['--down']);
  assert.equal(swapped['--chart-up'], base.tokens['--down'], 'K 線的漲跟著表格的漲一起換');
  assert.equal(swapped['--limit-up'], base.tokens['--limit-down'], '漲停換成跌停原本的顏色');
  assert.equal(swapped['--limit-down'], base.tokens['--up'], '跌停換成漲停指到的 var(--up)');
  const fonts = computeTokens(t, look({ fontNum: 'system' }));
  assert.equal(fonts['--font-num'], TOKEN_DEFAULTS['--font-num'], '介面照主題（指到數字字型）時，數字「和介面一樣」用主題的字型，不互指');
  assert.ok(!/var\(/.test(fonts['--font-num']));
});

test('var() 繞圈、指到自己的主題不收；對比算得到每一組（M3）', () => {
  const base = builtIn()[0]!;
  const loop = { id: 'test.loop', runsOn: ['device'], provides: { themes: [
    { id: 'self', title: '自己', scheme: 'dark' as const, tokens: { ...base.tokens, '--bg': 'var(--bg)' } },
    { id: 'pair', title: '互指', scheme: 'dark' as const, tokens: { ...base.tokens, '--up': 'var(--down)', '--down': 'var(--up)' } },
  ] } };
  assert.deepEqual(collectThemes([PRO, loop]).map((x) => x.id), [DEFAULT_DARK, DEFAULT_LIGHT, 'istock.theme-pro/dark', 'istock.theme-pro/light']);
  // 裝置上問瀏覽器不認得的顏色：那個值丟掉，等於少一個顏色，整套不收
  const odd = { id: 'test.odd', runsOn: ['device'], provides: { themes: [{ id: 'x', title: '怪', scheme: 'dark' as const, tokens: { ...base.tokens, '--bg': '#123456' } }] } };
  assert.deepEqual(collectThemes([odd], (v) => v !== '#123456').map((x) => x.id), []);
  assert.deepEqual(collectThemes([odd]).map((x) => x.id), ['test.odd/x']);
});

test('B1-5-2（計算）：寫法過得了、瀏覽器不認得的顏色也丟掉（CSS.supports 那一關）', () => {
  const raw = JSON.stringify({ colors: { [DEFAULT_DARK]: { '--up': '#00ff00', '--down': '#00ff01' } } });
  const { value, dropped } = parseAppearance(raw, (v) => v !== '#00ff01');
  assert.deepEqual(value.colors, { [DEFAULT_DARK]: { '--up': '#00ff00' } });
  assert.equal(dropped, 1);
});

test('整個 App 同一種字型（docs/plans/ui-design.md〈整體原則〉，手機與電腦一樣）：數字照主題時用介面的字型；自己選了等寬照選的', () => {
  const t = builtIn()[0]!;
  const mono = TOKEN_DEFAULTS['--font-num'];
  const v = computeTokens(t, look());
  assert.equal(v['--font-num'], v['--font-ui']);
  assert.notEqual(v['--font-num'], mono);
  assert.ok(!/var\(/.test(v['--font-num']));
  assert.equal(computeTokens(t, look({ fontNum: 'mono' }))['--font-num'], mono, '設定頁選了等寬：照選的');
});
