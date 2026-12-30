// 模組說明書（manifest.json）的定義與檢查（docs/plans/core-formats.md 第 3、4 節、6.2、6.3）。
// 同一份 Zod 定義產生 TypeScript 型別、在執行時檢查，之後要給別人寫模組時也能輸出 JSON Schema（z.toJSONSchema）。
// 只有伺服器與 CI 用（pnpm check、核心載入模組時）：裝置的程式不引用這個檔，打包不會帶到 Zod（@istock/model 的主入口不引用它）。
// 💡 說明書不准有不認得的欄位（拼錯的欄位名稱馬上被擋），和標準資料「不認得的選填欄位略過」不同。
import { z } from 'zod';
import { minutesOf } from './bars.ts';
import { marketProblems } from './market-check.ts';
import { isThemeToken, REQUIRED_COLORS, THEME_TOKENS, tokenValueOk, unresolvedVars } from './theme.ts';
import { evaluateWarmup } from './warmup.ts';

const ID = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const LOCAL_ID = /^[a-z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const RANGE = /^(?:>=|<=|>|<|=)?\d+(?:\.\d+){0,2}(?:\s+(?:>=|<=|>|<|=)?\d+(?:\.\d+){0,2})*$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ENTRY_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[\w./-]+\.(?:ts|js|mjs)$/;

export const CAPABILITIES = [
  'realtime.trade', 'realtime.book', 'realtime.bar', 'snapshot.market', 'snapshot.list', 'history.bar', 'history.trade',
  'instrument.list', 'history.corporateAction', 'account.read', 'order.place',
] as const;
/** 不帶參數的權限；network:<網域>、credentials:<名稱> 另外比對。 */
export const PLAIN_PERMISSIONS = ['account.read', 'order.place', 'notify.push', 'storage.device'] as const;
const PERMISSION = new RegExp(`^(?:${PLAIN_PERMISSIONS.map((p) => p.replace('.', '\\.')).join('|')}|network:[a-z0-9]+(?:[.-][a-z0-9]+)*|credentials:[A-Za-z][A-Za-z0-9_-]*)$`);
const ACTIVATION = /^(?:startup|(?:panel|page|widget|group|layer|indicator|condition|command):[a-z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*|dataType:[A-Za-z0-9./-]+)$/;

/** 帳務的標準資料（核心格式 2.8）。 */
const ACCOUNT_TYPES: ReadonlySet<string> = new Set(['position', 'balance']);

/** 一個週期最多疊幾條線（docs/tasks/ma-lines.md 3.3）。 */
export const MAX_LINES = 8;
/** 預設的週期：分 K（1～240 分）、日週月，或 minute（全部的分 K）、*（其他沒寫到的）。 */
const defaultIntervalOk = (v: string) => v === '*' || v === 'minute' || v === '1d' || v === '1w' || v === '1mo' || minutesOf(v) !== undefined;
const localId = z.string().regex(LOCAL_ID, '要用英文字母開頭，只用英文、數字與 -（例如 kline、next-interval、upColor）');
const title = z.string().min(1);
const param = z.strictObject({
  id: localId, type: z.enum(['integer', 'number', 'boolean', 'string', 'interval', 'color']),
  default: z.union([z.number(), z.string(), z.boolean()]), min: z.number().optional(), max: z.number().optional(), title: title.optional(),
});

/** 商品的種類（標準資料 Instrument.kind）。 */
export const INSTRUMENT_KINDS = ['stock', 'etf', 'warrant', 'index', 'future', 'option', 'other'] as const;
// tab：疊在分頁裡時標籤上的短名字（電腦版左下那組；沒寫就用 title）
// hideFor：選到這幾種商品時版面不顯示這個面板（D-011：五檔、分價、逐筆遇到指數不顯示；手機藏分頁、電腦藏標籤）
const panel = z.strictObject({
  id: localId, title, tab: z.string().min(1).max(6).optional(), linkable: z.boolean(), devices: z.array(z.enum(['desktop', 'tablet', 'phone'])).min(1),
  hideFor: z.array(z.enum(INSTRUMENT_KINDS)).min(1).optional(),
});
/**
 * 面板上留給別的模組放小元件的位置（自選股第 3 段）：instrumentActions 是個股的標題列（報價面板的名稱旁邊、手機個股頁的鈴鐺旁邊）；
 * instrumentNoteAction 是備註的按鈕（手機在標題列；電腦 K 線在漲跌幅的後面）；
 * instrumentNote 是個股的標題下面一整行（自選股第 4 段的備註）；instrumentHolding 是這一檔持有多少（帳務第 3 段：手機在漲跌的右邊、電腦 K 線在備註那一行）；topBar 是外殼的頂端一行（大盤指數第 2 段的頂端加權，D-011），不跟著哪一檔換。
 */
export const WIDGET_SLOTS = ['instrumentActions', 'instrumentNoteAction', 'instrumentNote', 'instrumentHolding', 'topBar'] as const;
// 小元件（自選股第 3 段）：一個模組交給別的面板放的一小塊畫面（例如自選股的 ☆）。放的面板只留位置，不認得它的規則。
const widget = z.strictObject({ id: localId, title, slot: z.enum(WIDGET_SLOTS) });
// 自動群組（自選股第 5 段）：模組提供的唯讀群組（例如最近看過），內容由那個模組更新，自選股模組只顯示。
// panel：選到這一組時由同一個模組的這個面板畫；private：別的模組看不到裡面有哪幾檔（docs/tasks/accounting.md 第 3 段）。兩個都選填，版本不變（核心格式 1.7）。
const group = z.strictObject({ id: localId, title, panel: localId.optional(), private: z.boolean().optional() });
// 圖層（畫線第 3 段）：模組畫在 K 線圖上的一層（例如畫線）。K 線圖只給圖面（SDK 的 ChartSurface），不認得圖層的內容。
const layer = z.strictObject({ id: localId, title });
// 整頁（交易分析第 4 段）：外殼的一整頁，和看盤那一頁並排，網址是 #/page/<id>。頂端一行照這裡列出入口；hidden 是還沒做完、先不列。
// devices 只寫 desktop 的，iPad 直放與手機不列。手機的入口在底部快捷列，一格放不下長的名稱，寫 tab（選填，版本不變）。要讀帳務的（account.read）沒有帳務時也不列。
const page = z.strictObject({ id: localId, title, devices: z.array(z.enum(['desktop', 'tablet', 'phone'])).min(1), tab: z.string().min(1).max(4).optional(), hidden: z.boolean().optional() });
const indicator = z.strictObject({
  id: localId, title, input: z.string().min(1), params: z.array(param),
  outputs: z.array(z.strictObject({ id: localId, title, plot: z.enum(['line', 'histogram', 'band', 'marker']), place: z.enum(['overlay', 'pane']) })).min(1),
  warmup: z.string().min(1),
  // 疊在 K 線上時的簡稱（圖上寫成簡稱接參數，例如 MA20）與每個週期預設疊哪幾條（docs/tasks/ma-lines.md 3.2）。
  short: z.string().min(1).max(6).optional(),
  defaults: z.array(z.strictObject({
    intervals: z.array(z.string()).min(1),
    lines: z.array(z.record(z.string(), z.union([z.number(), z.string(), z.boolean()]))).min(1).max(MAX_LINES),
  })).optional(),
});
const condition = z.strictObject({ id: localId, title, input: z.string().min(1), params: z.array(param) });
const command = z.strictObject({ id: localId, title, keys: z.string().min(1).optional() });
const setting = z.strictObject({
  id: localId, type: z.enum(['integer', 'number', 'boolean', 'string', 'interval', 'color']),
  default: z.union([z.number(), z.string(), z.boolean()]), scope: z.enum(['device', 'user']), title,
});
// 主題（第一批第 5 段）：只有資料、沒有程式；tokens 是「樣式變數 → 值」，能設哪些、值的寫法見 theme.ts。
const theme = z.strictObject({ id: localId, title, scheme: z.enum(['dark', 'light']), tokens: z.record(z.string(), z.string()) });
const dataType = z.strictObject({ type: z.string().regex(/^[a-z0-9.-]+\/[A-Za-z][A-Za-z0-9]*$/, '寫成「模組 id/名稱」'), v: z.int().min(0), doc: z.string().optional() });

// 市場規則（草案 4.1）：只有資料、沒有程式；伺服器與裝置都照它算，欄位之間對不對得上見 market-check.ts。
// 時刻與時差的寫法不對就不往下查（abort）：後面的檢查要拿它來算。
const clock = z.string().regex(/^(?:[0-3]\d|4[0-7]):[0-5]\d$/, { error: '時刻要寫成 HH:MM（隔天的寫 24:00 以上，最晚 47:59）', abort: true });
const day = z.string().regex(DAY, '日期要寫成 YYYY-MM-DD');
const auctions = { preopen: clock.optional(), openingAuction: clock.optional(), closingAuction: clock.optional() };
const VENUE = /^[A-Z]+$/;
const market = z.strictObject({
  id: localId, title,
  venues: z.array(z.string().regex(VENUE, '要用大寫英文字母，例如 TWSE')).min(1),
  timeZone: z.string().min(1),
  utcOffset: z.string().regex(/^[+-](?:0\d|1[0-4]):[0-5]\d$/, { error: '時差要寫成 +08:00', abort: true }).optional(),
  displayTimeZone: z.string().min(1).optional(),
  currency: z.string().regex(/^[A-Z]{3}$/, '要寫成三個大寫字母，例如 TWD'),
  sessions: z.array(z.strictObject({
    id: localId, title: title.optional(), on: z.enum(['same', 'previous', 'dayBefore']).optional(), extended: z.boolean().optional(), open: clock, close: clock, lateUntil: clock, ...auctions,
  })).min(1),
  holidays: z.strictObject({
    years: z.array(z.int().min(2000).max(2100)),
    closed: z.array(z.strictObject({ day, name: title })),
    exceptions: z.array(z.strictObject({
      day, sessions: z.array(z.strictObject({ id: localId, open: clock.optional(), close: clock.optional(), lateUntil: clock.optional(), ...auctions })).min(1),
    })).optional(),
  }).optional(),
  kinds: z.partialRecord(z.enum(INSTRUMENT_KINDS), z.strictObject({
    lotSize: z.int().positive(), tickRule: z.string().min(1), multiplier: z.number().positive().optional(), corporateActions: z.boolean().optional(), priceLimit: z.boolean().optional(),
    settlement: z.strictObject({ week: z.int().min(1).max(4), weekday: z.int().min(1).max(5), close: clock }).optional(),
  })),
  tickRules: z.array(z.strictObject({
    name: z.string().regex(ID), decimals: z.int().min(0).max(8),
    bands: z.array(z.strictObject({ from: z.int().min(0), tick: z.int().positive() })).min(1), offTick: z.boolean().optional(),
  })).optional(),
  listing: z.enum(['search']).optional(),
  booksPerSecond: z.int().positive().max(50).optional(),
  bookLevels: z.int().positive().max(5).optional(),
  partialTrades: z.boolean().optional(),
});

const quota = z.strictObject({ max: z.int().positive().optional(), scope: z.enum(['connection', 'login']).optional(), reported: z.boolean().optional() });
const capability = z.strictObject({
  name: z.enum(CAPABILITIES),
  uses: z.record(z.string(), z.union([z.number().positive(), z.literal('reported')])).optional(),
  rate: z.strictObject({ count: z.int().positive(), perSeconds: z.number().positive() }).optional(),
  perRequest: z.int().positive().optional(),
  intervals: z.array(z.string().regex(/^[1-9]\d*(?:m|d|w|mo)$/)).optional(),
  earliest: z.string().regex(DAY).optional(),
});
const adapter = z.strictObject({
  source: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  venues: z.array(z.string().regex(VENUE)).min(1),
  quotas: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/), quota),
  capabilities: z.array(capability).min(1),
  credentials: z.array(z.strictObject({ name: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]*$/), title, for: z.array(z.string().min(1)).min(1) })),
});

const KIND_TEXT = { color: '顏色', length: '長度（px）', font: '字型', time: '時間（s、ms）', weight: '字重（100～900）' } as const;

export const manifestSchema = z.strictObject({
  manifest: z.literal(0),
  id: z.string().regex(ID, '要用小寫英文、數字、- 與 .，例如 istock.kline-chart'),
  name: title,
  version: z.string().regex(SEMVER, '要寫成 主.次.修'),
  description: z.string().optional(),
  core: z.string().regex(RANGE, '要寫成版本範圍，例如 >=0 <1'),
  runsOn: z.array(z.enum(['device', 'server'])).min(1),
  activation: z.array(z.string().regex(ACTIVATION, '不認得的載入時機')).min(1),
  requires: z.array(z.strictObject({ type: z.string().min(1), v: z.int().min(0), mode: z.enum(['live', 'history', 'snapshot']) })).optional(),
  provides: z.strictObject({
    panels: z.array(panel).optional(),
    pages: z.array(page).optional(),
    widgets: z.array(widget).optional(),
    groups: z.array(group).optional(),
    layers: z.array(layer).optional(),
    indicators: z.array(indicator).optional(),
    conditions: z.array(condition).optional(),
    commands: z.array(command).optional(),
    settings: z.array(setting).optional(),
    dataTypes: z.array(dataType).optional(),
    themes: z.array(theme).optional(),
    markets: z.array(market).min(1).optional(),
    adapter: adapter.optional(),
  }),
  permissions: z.array(z.string().regex(PERMISSION, '不認得的權限')).optional(),
  process: z.enum(['shared', 'separate']).optional(),
  entry: z.strictObject({ device: z.string().regex(ENTRY_PATH, '要是模組資料夾裡的相對路徑').optional(), server: z.string().regex(ENTRY_PATH, '要是模組資料夾裡的相對路徑').optional() }),
}).superRefine((m, ctx) => {
  const add = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
  const isAdapter = m.provides.adapter !== undefined;
  // 只提供主題或市場規則的模組是純資料：不用進入點（主程式打包時、伺服器啟動時讀說明書就好，開機不必多下載一個檔）。
  const onlyData = Object.entries(m.provides).every(([kind, v]) => v === undefined || kind === 'themes' || kind === 'markets');
  for (const side of ['device', 'server'] as const) {
    if (m.runsOn.includes(side) && !m.entry[side] && !onlyData) add(['entry', side], `runsOn 有 ${side}，entry 要有 ${side}`);
    if (!m.runsOn.includes(side) && m.entry[side]) add(['entry', side], `runsOn 沒有 ${side}，entry 不能有 ${side}`);
  }
  if (new Set(m.runsOn).size !== m.runsOn.length) add(['runsOn'], '重複');
  const provided = Object.entries(m.provides).filter(([, v]) => v !== undefined);
  if (!provided.length) add(['provides'], '至少要提供一樣東西');
  if (isAdapter && m.runsOn.some((s) => s !== 'server')) add(['runsOn'], '轉接器只跑在伺服器');
  if (m.process && !isAdapter) add(['process'], '只有轉接器能寫 process');
  // 轉接器以外的模組不能同時連外又拿即時行情：等於能把行情轉給別人（草案第 4 節、藍圖第 5 節的轉接規定）。
  const network = (m.permissions ?? []).findIndex((p) => p.startsWith('network:'));
  if (!isAdapter && network >= 0 && (m.requires ?? []).some((r) => r.mode === 'live')) {
    add(['permissions', network], '轉接器以外的模組不能同時要 network 權限與即時行情（requires 的 mode 是 live）');
  }
  // 帳務（核心格式 2.8）：要拿就要寫明 account.read；拿得到的不能連外，提供群組時不能讓別的模組從群組看出持有哪幾檔。
  const accountRead = (m.permissions ?? []).includes('account.read');
  (m.requires ?? []).forEach((r, i) => { if (ACCOUNT_TYPES.has(r.type) && !accountRead) add(['requires', i], `要 ${r.type} 就要在 permissions 寫 account.read`); });
  if (!isAdapter && accountRead && network >= 0) add(['permissions', network], '轉接器以外的模組不能同時要 network 與 account.read 權限');
  m.provides.groups?.forEach((g, i) => {
    if (accountRead && !g.private) add(['provides', 'groups', i, 'private'], '有 account.read 的模組提供的群組要寫 private: true');
    if (g.panel !== undefined && !m.provides.panels?.some((p) => p.id === g.panel)) add(['provides', 'groups', i, 'panel'], `provides.panels 沒有 ${g.panel}（只能用自己的面板）`);
  });
  const credentialNames = new Set((m.provides.adapter?.credentials ?? []).map((c) => c.name));
  (m.permissions ?? []).forEach((p, i) => {
    if (!p.startsWith('credentials:')) return;
    if (!isAdapter) add(['permissions', i], 'credentials 權限只給轉接器');
    else if (!credentialNames.has(p.slice('credentials:'.length))) add(['permissions', i], `provides.adapter.credentials 沒有 ${p.slice('credentials:'.length)}`);
  });
  if (new Set(m.permissions ?? []).size !== (m.permissions ?? []).length) add(['permissions'], '重複');
  if (m.provides.widgets && !m.runsOn.includes('device')) add(['runsOn'], '小元件要跑在裝置上（runsOn 要有 device）');
  if (m.provides.themes && !m.runsOn.includes('device')) add(['runsOn'], '主題要跑在裝置上（runsOn 要有 device）');
  if (m.provides.groups && !m.runsOn.includes('device')) add(['runsOn'], '自動群組要跑在裝置上（runsOn 要有 device）');
  if (m.provides.pages && !m.runsOn.includes('device')) add(['runsOn'], '整頁要跑在裝置上（runsOn 要有 device）');
  if (m.provides.layers && !m.runsOn.includes('device')) add(['runsOn'], '圖層要跑在裝置上（runsOn 要有 device）');
  // 市場規則兩邊都要用（K 棒、交易日在伺服器算，圖與升降單位在裝置算）：不是說明書的別種東西順便帶的，自己一個模組。
  if (m.provides.markets) {
    if (provided.length > 1) add(['provides'], '市場模組只提供 markets，別的放在別的模組');
    if (!m.runsOn.includes('device') || !m.runsOn.includes('server')) add(['runsOn'], '市場模組兩邊都要用（runsOn 要有 device 與 server）');
    const all = m.provides.markets;
    const names = new Set(all.flatMap((x) => (x.tickRules ?? []).map((t) => t.name)));
    all.forEach((x, i) => {
      for (const p of marketProblems(x)) add(['provides', 'markets', i, ...p.path], p.message);
      for (const [kind, rules] of Object.entries(x.kinds)) if (!names.has(rules.tickRule)) add(['provides', 'markets', i, 'kinds', kind, 'tickRule'], `tickRules 沒有 ${rules.tickRule}`);
    });
  }
  if (onlyData && m.provides.themes && m.runsOn.includes('server')) add(['runsOn'], '只提供主題的模組只跑在裝置上（runsOn 寫 device）');
  m.provides.themes?.forEach((t, i) => {
    for (const [name, value] of Object.entries(t.tokens)) {
      if (!isThemeToken(name)) add(['provides', 'themes', i, 'tokens', name], '不認得的樣式變數（能設的見 packages/model/src/theme.ts 的 THEME_TOKENS）');
      else if (!tokenValueOk(THEME_TOKENS[name], value)) add(['provides', 'themes', i, 'tokens', name], `值不是${KIND_TEXT[THEME_TOKENS[name]]}：${value.slice(0, 40)}`);
    }
    const missing = REQUIRED_COLORS.filter((c) => !Object.hasOwn(t.tokens, c));
    if (missing.length) add(['provides', 'themes', i, 'tokens'], `主題要給齊必填的顏色，少了 ${missing.join('、')}`);
    const loops = unresolvedVars(Object.fromEntries(Object.entries(t.tokens).filter(([name]) => isThemeToken(name))));
    if (loops.length) add(['provides', 'themes', i, 'tokens'], `var() 繞圈或指到沒有值的變數：${loops.join('、')}`);
  });
  m.provides.indicators?.forEach((ind, i) => {
    const params = new Map(ind.params.map((p) => [p.id, p]));
    // 暖機是數字、數字參數與 + - * / ( ) 的算式（warmup.ts；寫錯在裝置上會變成 0，不暖機也不報錯，所以在這裡擋）：
    // 先看名稱，再用每個參數的預設值真的算一次，算不出來（語法錯）也擋。
    const warmupAt = ['provides', 'indicators', i, 'warmup'];
    const names = ind.warmup.match(/[A-Za-z][A-Za-z0-9]*/g) ?? [];
    const badName = names.find((name) => { const p = params.get(name); return !p || (p.type !== 'integer' && p.type !== 'number'); });
    if (badName) add(warmupAt, `不是數字參數：${badName}（參數 id 有 - 的不能用在暖機的算式裡）`);
    else if (!Number.isFinite(evaluateWarmup(ind.warmup, Object.fromEntries(ind.params.map((p) => [p.id, p.default]))) ?? Number.NaN)) add(warmupAt, '算式寫不懂或算不出數字（例如除以 0）：只能寫數字、數字參數、+ - * / 與括號（例如 period - 1、period * 5）');
    const seen = new Set<string>();
    ind.defaults?.forEach((d, j) => {
      const at = ['provides', 'indicators', i, 'defaults', j];
      for (const v of new Set(d.intervals)) {
        if (seen.has(v)) add([...at, 'intervals'], `${v} 在前面的預設已經寫過（只會用第一個）`);
        seen.add(v);
      }
      d.intervals.forEach((v, k) => { if (!defaultIntervalOk(v)) add([...at, 'intervals', k], `不認得的週期：${v}（寫 1d、1w、1mo、1～240 分如 5m，或 minute、*）`); });
      if (new Set(d.intervals).size !== d.intervals.length) add([...at, 'intervals'], '重複');
      d.lines.forEach((line, k) => {
        for (const [name, value] of Object.entries(line)) {
          const p = params.get(name);
          const where = [...at, 'lines', k, name];
          if (!p) { add(where, `params 沒有這個參數：${name}`); continue; }
          const typeOk = p.type === 'integer' ? Number.isInteger(value) : p.type === 'number' ? typeof value === 'number' && Number.isFinite(value) : p.type === 'boolean' ? typeof value === 'boolean' : typeof value === 'string';
          if (!typeOk) { add(where, p.type === 'integer' ? '要是整數' : `種類要是 ${p.type}`); continue; }
          if (typeof value === 'number' && ((p.min !== undefined && value < p.min) || (p.max !== undefined && value > p.max))) add(where, `要在 ${p.min ?? ''}～${p.max ?? ''} 之間`);
        }
      });
    });
  });
  if (m.provides.themes?.length === 0) add(['provides', 'themes'], '至少要有一個主題');
  const ids: Record<string, Set<string>> = {};
  for (const kind of ['panels', 'pages', 'widgets', 'groups', 'layers', 'indicators', 'conditions', 'commands', 'settings', 'themes'] as const) {
    const seen = new Set<string>();
    (m.provides[kind] ?? []).forEach((item, i) => {
      if (seen.has(item.id)) add(['provides', kind, i, 'id'], `id 重複：${item.id}`);
      seen.add(item.id);
    });
    ids[kind] = seen;
  }
  const activationKind: Record<string, string> = { panel: 'panels', page: 'pages', widget: 'widgets', group: 'groups', layer: 'layers', indicator: 'indicators', condition: 'conditions', command: 'commands' };
  m.activation.forEach((a, i) => {
    const [prefix, id] = a.split(':') as [string, string | undefined];
    const kind = activationKind[prefix];
    if (kind && id && !ids[kind]!.has(id)) add(['activation', i], `provides.${kind} 沒有 ${id}`);
  });
  m.provides.pages?.forEach((p, i) => {
    if (!m.activation.includes(`page:${p.id}`)) add(['provides', 'pages', i, 'id'], `activation 要有 page:${p.id}`);
  });
  // 小元件只照載入時機 widget:<id> 載入：只寫在 provides.widgets、沒寫載入時機的，主程式永遠載不到（獨立查核第 1 輪）
  m.provides.widgets?.forEach((w, i) => {
    if (!m.activation.includes(`widget:${w.id}`)) add(['provides', 'widgets', i, 'id'], `activation 要有 widget:${w.id}`);
  });
  // 自動群組也一樣：只照 group:<id> 在開 App 時建好
  m.provides.groups?.forEach((g, i) => {
    if (!m.activation.includes(`group:${g.id}`)) add(['provides', 'groups', i, 'id'], `activation 要有 group:${g.id}`);
  });
  // 圖層也一樣：只照 layer:<id> 在打開 K 線圖時載入
  m.provides.layers?.forEach((l, i) => {
    if (!m.activation.includes(`layer:${l.id}`)) add(['provides', 'layers', i, 'id'], `activation 要有 layer:${l.id}`);
  });
  const quotas = new Set(Object.keys(m.provides.adapter?.quotas ?? {}));
  m.provides.adapter?.capabilities.forEach((c, i) => {
    for (const name of Object.keys(c.uses ?? {})) if (!quotas.has(name)) add(['provides', 'adapter', 'capabilities', i, 'uses', name], `quotas 沒有 ${name}`);
  });
});

/**
 * 好幾份市場規則放在一起有沒有衝突（一個市場代碼只能照一份規則，規則的 id 與升降單位的名稱也不能重複）。
 * pnpm check 拿全部市場模組的一起查；伺服器與裝置啟動時 installMarkets 也會擋。
 */
export function marketClashes(markets: readonly { id: string; venues: readonly string[]; tickRules?: readonly { name: string }[] | undefined }[]): string[] {
  const out: string[] = [];
  const check = (what: string, list: readonly string[]) => { for (const v of new Set(list.filter((x, i) => list.indexOf(x) !== i))) out.push(`${what}重複：${v}`); };
  check('id ', markets.map((m) => m.id));
  check('市場代碼', markets.flatMap((m) => [...new Set(m.venues)]));
  check('升降單位的名稱', markets.flatMap((m) => [...new Set((m.tickRules ?? []).map((t) => t.name))]));
  return out;
}

export type Manifest = z.infer<typeof manifestSchema>;

export interface ManifestError { path: string; message: string }

const pathText = (path: readonly PropertyKey[]) => path.map(String).join('.') || '（整份）';

/** 檢查一份說明書（JSON.parse 之後的值）。錯誤寫出是哪個欄位。 */
export function checkManifest(value: unknown): { ok: true; manifest: Manifest } | { ok: false; errors: ManifestError[] } {
  const result = manifestSchema.safeParse(value);
  if (result.success) return { ok: true, manifest: result.data };
  return {
    ok: false,
    errors: result.error.issues.map((issue) => {
      const keys = issue.code === 'unrecognized_keys' ? `：${issue.keys.join('、')}` : '';
      const message = issue.code === 'unrecognized_keys' ? '不認得的欄位' : issue.message;
      return { path: pathText(issue.path), message: `${message}${keys}` };
    }),
  };
}

/** 每一邊的進入點要匯出哪幾種（草案 6.2：用說明書裡的 id 當名稱）。 */
const KINDS_BY_SIDE = {
  device: ['panels', 'pages', 'widgets', 'groups', 'layers', 'indicators', 'conditions', 'commands'],
  server: ['indicators', 'conditions'],
} as const;

/**
 * 進入點匯出的名稱和說明書的 provides 對不對得上：每一種匯出一個物件，鍵就是 provides 裡的 id，例如
 * export const indicators = { macd: computeMacd }。轉接器在伺服器的進入點匯出 adapter。少匯出、多匯出都算錯。
 */
export function checkEntryExports(manifest: Manifest, side: 'device' | 'server', moduleExports: Record<string, unknown>): ManifestError[] {
  const errors: ManifestError[] = [];
  const where = `entry.${side}`;
  const kinds: readonly string[] = KINDS_BY_SIDE[side];
  for (const kind of kinds) {
    const declared = new Set(((manifest.provides as Record<string, { id: string }[] | undefined>)[kind] ?? []).map((item) => item.id));
    const exported = moduleExports[kind];
    if (exported !== undefined && (typeof exported !== 'object' || exported === null)) {
      errors.push({ path: where, message: `匯出的 ${kind} 要是物件（鍵是 provides.${kind} 的 id）` });
      continue;
    }
    const names = new Set(Object.keys(exported ?? {}));
    for (const id of declared) if (!names.has(id)) errors.push({ path: where, message: `少匯出 ${kind}.${id}（說明書的 provides.${kind} 有）` });
    for (const id of names) if (!declared.has(id)) errors.push({ path: where, message: `多匯出 ${kind}.${id}（說明書的 provides.${kind} 沒有）` });
    // 自動群組的提供者是函式（GroupProviderFactory）：不是的話開 App 才會壞（自選股第 5 段獨立查核第 1 輪 10）
    // 圖層的提供者也一樣（LayerFactory，畫線第 3 段）
    if (kind === 'groups' || kind === 'layers' || kind === 'pages') for (const id of names) if (declared.has(id) && typeof (exported as Record<string, unknown>)[id] !== 'function') errors.push({ path: where, message: `匯出的 ${kind}.${id} 要是函式（建立提供者）` });
  }
  const hasAdapter = manifest.provides.adapter !== undefined && side === 'server';
  if (hasAdapter && moduleExports.adapter === undefined) errors.push({ path: where, message: '少匯出 adapter（說明書有 provides.adapter）' });
  if (!hasAdapter && moduleExports.adapter !== undefined) errors.push({ path: where, message: '多匯出 adapter（說明書沒有 provides.adapter，或這一邊不是 server）' });
  return errors;
}
