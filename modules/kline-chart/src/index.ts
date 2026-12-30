// K 線圖面板（docs/tasks/skeleton.md 5b、docs/tasks/first-release-batch1.md 第 1 段）：Lightweight Charts v5。
// - 週期：分 K 有 1、2、3、5、10、15、30、60 分與自訂（1～240 分）；日、週、月各有原始與還原權息。分 K 沒有還原。
// - 工具列只露出釘選的幾個週期（預設 2 分、5 分、還原日、還原週、還原月；電腦版第 4 段），其他的收在「更多」；在「更多」裡點 ☆ 釘選或拿掉，
//   存在裝置上。不用長按：長按在 iPhone 上會變成選字，也不容易發現（實作者自己選的做法）。正在看的週期沒有釘選時，也暫時露出來。
// - 鍵盤：焦點在這個面板裡（不在輸入框）時，1、2、3、5、0（60 分）切分 K，D、W、M 切日、週、月，A 在原始與還原之間切。
// - 每個面板各記各的週期（PanelContext.key）；新的面板用這台裝置最後選的。
// - 切換個股與週期都只換資料、不重建圖表（藍圖第 6 節第 5 點；5-4、5-21 檢查 canvas 還是同一個畫面元素）。
// - 每個週期各疊一組線（docs/tasks/ma-lines.md）：能疊的指標與每個週期的預設由指標模組的說明書決定（均線模組 istock.indicator-ma
//   給 MA、EMA），這裡不認得任何一個指標（lines.ts）。用圖上畫的那一條序列算：還原的圖疊的是還原價的均線；日、週多拿範圍以前的
//   K 棒暖機，最左邊那根就有值（月 K 畫的是手上全部的，沒得暖機）。圖的左上角列出每條線的名稱與數值（十字線指到的那一根，沒指時是最後一根）。
// - 建圖時把 layout.attributionLogo 設成 false：預設是開的，點了會把網頁的網址送給 TradingView（〈平台事實〉）；
//   作者與連結放在關於頁（D-004 第 4 點）。圖的外框帶無障礙標籤：商品、週期、是不是還原與根數。
// - 一根收完之後晚到的成交改的是同一個 start 的那一根（historicalUpdate），不是最後一根（5-6）。
// - 電腦版（docs/tasks/desktop-layout.md 第 4 段，草稿 P07；P10 修過）：上面是標題列（head.ts：☆、股名、代號、成交價、漲跌，
//   右邊週期列與「⋯」），下面一行是備註（別的模組的小元件）；圖的左上角第一行是線的值，游標停在 K 線上時第二行是那一根的
//   開高低收、漲跌、量（不寫日期）；成交量在 K 線下面自己的一格（共用時間軸與十字線，副圖之後也接在下面）；右軸的現價、到價提醒、鈴鐺和手機一樣（tags.ts）。
//   「⋯」先放均線設定（指標包做好時清單加在這裡）。
// - 兩張 K 線比較（電腦版第 5 段）：同一頁的電腦版 K 線都登記在 sync.ts；標題列的連結圖示打開時同步縮放、拖動日期、十字線、週期，
//   用時間對齊（同步中每張放大家的時間合起來那一串，自己沒有的時間是空的一格）。股名點了換股（pick.ts），挑了就固定看那一檔
//   （PanelContext.fixed，存在版面裡）。
// - 圖面（畫線第 3 段，surface.ts）：別的模組（說明書的 provides.layers，例如畫線）在 K 線那一格登記一層，和 K 棒同一格畫；
//   這裡只交出資料（setData）、同步的空格（logicals）與按鍵，不認得任何一層的內容。沒有層時圖和以前一樣。
// - 期貨近月（台指期第 5 段，rolls.ts）：以前的月份照換月的價差調平過（資料中心調好的），換月那一根畫一條細線，指到時寫調了多少點。
// - 今天那一塊（電腦版第 6 段，today.ts）：版面把今日走勢接在今天的 K 棒右邊時，這裡在 K 棒與價格軸之間讓出位置、交出共用的座標
//   （價格軸與今天的分鐘），不認得接上來的面板。
// 這個檔在 Node 也要載得了（說明書的檢查）：Lightweight Charts 在建圖時才用到 DOM。
import { CandlestickSeries, ColorType, createChart, CrosshairMode, HistogramSeries, LineSeries } from 'lightweight-charts';
import type { CandlestickData, HistogramData, IChartApi, ISeriesApi, LineData, LineWidth, LogicalRange, MouseEventParams, Time, UTCTimestamp } from 'lightweight-charts';
import { afterPaint, chartTime, MAX_MINUTE_INTERVAL, minutesOf, shownDecimals, STROKES, volumeUnit } from '@istock/sdk';
import type { Bar, ChartInterval, ContinuousRoll, DailyNote, IndicatorInfo, InstrumentId, LayerHost, Micros, MinuteInterval, Panel, PanelContext, PanelFactory, SurfaceChange, SurfaceData, SwitchInput } from '@istock/sdk';
import { createPriceTags } from './tags.ts';
import { createHead } from './head.ts';
import { createStepper } from './stepper.ts';
import { chartDate, infoText, tickLabel, volumeValue } from './info.ts';
import { axisTime, blend, createPressBox, pressInfo, futureReference, outsideBar, referenceClose } from './press.ts';
import { colorIndex, LINE_COLORS, lineGroup, lineLabel, linesSetting, loadLines, MAX_LINES, paramOk, saveLines, warmupFor, widthOf } from './lines.ts';
import type { Line } from './lines.ts';
import { createStockPicker } from './pick.ts';
import { createSyncGroup } from './sync.ts';
import type { SyncMember } from './sync.ts';
import { createRollLines, rollMarks, rollText } from './rolls.ts';
import type { RollMark } from './rolls.ts';
import { createSurface } from './surface.ts';
import { createToday } from './today.ts';
import type { Today } from './today.ts';
import { createDockBox, readDockModes } from './dock-modes.ts';

export interface ChartMode { interval: ChartInterval; adjusted: boolean; label: string }

/** 分 K 的固定週期（💡）。 */
export const MINUTE_CHOICES: readonly number[] = [1, 2, 3, 5, 10, 15, 30, 60];
const minuteMode = (n: number): ChartMode => ({ interval: `${n}m` as MinuteInterval, adjusted: false, label: `${n}分` });
/** 全部的固定週期：分 K，與日、週、月各有原始與還原。 */
export const MODES: readonly ChartMode[] = [
  ...MINUTE_CHOICES.map(minuteMode),
  { interval: '1d', adjusted: false, label: '日' },
  { interval: '1d', adjusted: true, label: '還原日' },
  { interval: '1w', adjusted: false, label: '週' },
  { interval: '1w', adjusted: true, label: '還原週' },
  { interval: '1mo', adjusted: false, label: '月' },
  { interval: '1mo', adjusted: true, label: '還原月' },
];
/** 預設釘選在工具列上的週期（✅ 使用者 2026-12-13，手機和電腦一樣）；自己釘過的照存的（DeviceSettings.pinned）。 */
export const DEFAULT_PINNED: readonly string[] = ['2m', '5m', '1d+adj', '1w+adj', '1mo+adj'];
/** 這台裝置第一次打開時看的週期：還原日（預設釘選裡的；不是釘選的「日」，週期列才是剛好五個，DL-4-2）。 */
export const DEFAULT_MODE = '1d+adj';
/** 拿 K 線失敗時再試前等的時間（毫秒）；試完還不行才寫「拿不到 K 線」。 */
const LOAD_RETRY_MS = [500, 2000];
/** 日 K 為什麼只有最近幾個月（docs/tasks/us-stocks.md 第 4 段）。 */
const DAILY_NOTES: Record<DailyNote, string> = {
  noKey: '日 K 只有最近幾個月：還沒設定 Tiingo 的金鑰', // leak-ok: 畫面上的字，不是金鑰
  badKey: '日 K 只有最近幾個月：Tiingo 說金鑰不對，要重新存一次', // leak-ok: 畫面上的字，不是金鑰
  quota: '日 K 只有最近幾個月：Tiingo 的額度用完了，過一陣子自己補',
  notFound: '日 K 只有最近幾個月：Tiingo 沒有這個代號',
  failed: '日 K 只有最近幾個月：Tiingo 連不上，過一陣子自己再試',
};
/** 這台裝置的設定（最後選的週期、均線、釘選）；新的面板用這裡的週期。 */
const KEY = 'istock.kline';
/** 每個面板各自的週期（PanelContext.key → 週期），💡 最多留 20 個（最久沒用的先丟）。 */
const PANEL_STORE = 'istock.kline.panels';
const PANELS_MAX = 20;

/** 圖表的顏色與字：Lightweight Charts 不吃 CSS 變數，從樣式變數（apps/web/src/styles/tokens.css 的 --chart-*）讀出來交給它（第一批第 2 段）。 */
export interface ChartStyle {
  background: string; text: string; grid: string; border: string;
  up: string; down: string; volumeUp: string; volumeDown: string;
  /** 每條線的顏色（第 1～8 條；docs/tasks/ma-lines.md 3.6）。 */
  ma: string; ma2: string; ma3: string; ma4: string; ma5: string; ma6: string; ma7: string; ma8: string;
  /** 重點色（手機的到價提醒線）。 */
  accent: string;
  font: string; fontSize: string;
}
const STYLE_VARS: Record<keyof ChartStyle, string> = {
  background: '--chart-bg', text: '--chart-text', grid: '--chart-grid', border: '--chart-border',
  up: '--chart-up', down: '--chart-down', volumeUp: '--chart-volume-up', volumeDown: '--chart-volume-down',
  ma: '--chart-ma', ma2: '--chart-ma-2', ma3: '--chart-ma-3', ma4: '--chart-ma-4', ma5: '--chart-ma-5', ma6: '--chart-ma-6', ma7: '--chart-ma-7', ma8: '--chart-ma-8',
  font: '--chart-font', fontSize: '--chart-font-size', accent: '--accent',
};
export function readChartStyle(element: Element): ChartStyle {
  const style = getComputedStyle(element);
  const out = {} as ChartStyle;
  for (const [key, name] of Object.entries(STYLE_VARS) as [keyof ChartStyle, string][]) out[key] = style.getPropertyValue(name).trim();
  return out;
}
/** 主題的第幾個線色（從 0 數）。 */
const paletteColor = (c: ChartStyle, k: number): string => [c.ma, c.ma2, c.ma3, c.ma4, c.ma5, c.ma6, c.ma7, c.ma8][k]!;
/** 第 n 條線（從 0 數）的顏色：自己挑的，沒挑照第幾條。 */
export const lineColor = (c: ChartStyle, n: number, line?: Line): string => paletteColor(c, colorIndex(line, n));
/** 字級的變數（例如 12px）換成圖表要的數字；讀不懂的用圖表的預設 12。 */
const pixels = (value: string) => { const n = Number.parseFloat(value); return Number.isFinite(n) && n > 0 ? n : 12; };

export const modeKey = (m: Pick<ChartMode, 'interval' | 'adjusted'>) => `${m.interval}${m.adjusted ? '+adj' : ''}`;
/** modeKey 裡的週期（1d+adj → 1d）；還沒畫過（空的）是 undefined。每根 K 棒都會問，所以不查表。 */
const intervalOfKey = (key: string | undefined) => key?.split('+')[0] || undefined;
const isMinuteMode = (m: Pick<ChartMode, 'interval'>) => minutesOf(m.interval) !== undefined;

/** 存起來的週期（例如 2m、1d+adj、自訂的 7m）換回週期；看不懂的回 undefined。 */
export function modeFromKey(key: string | undefined): ChartMode | undefined {
  if (!key) return undefined;
  const fixed = MODES.find((m) => modeKey(m) === key);
  if (fixed) return fixed;
  const n = minutesOf(key);
  return n === undefined ? undefined : minuteMode(n);
}

/** 自訂的分鐘數：1～240 的整數；不對時回傳原因。 */
export function parseCustomMinutes(text: string): { ok: true; minutes: number } | { ok: false; reason: string } {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return { ok: false, reason: `要 1～${MAX_MINUTE_INTERVAL} 的整數分鐘` };
  const n = Number(t);
  if (n < 1 || n > MAX_MINUTE_INTERVAL) return { ok: false, reason: `要 1～${MAX_MINUTE_INTERVAL} 的整數分鐘` };
  return { ok: true, minutes: n };
}

/** 鍵盤的快捷鍵（💡）：數字切分 K，D、W、M 切日、週、月（照現在是不是還原），A 在原始與還原之間切。 */
export function modeForKey(key: string, current: ChartMode): ChartMode | undefined {
  const minutes: Record<string, number> = { '1': 1, '2': 2, '3': 3, '5': 5, '0': 60 };
  if (key in minutes) return minuteMode(minutes[key]!);
  const k = key.toLowerCase();
  const daily: Record<string, ChartInterval> = { d: '1d', w: '1w', m: '1mo' };
  const adjusted = !isMinuteMode(current) && current.adjusted;
  if (k in daily) return modeFromKey(modeKey({ interval: daily[k]!, adjusted }));
  if (k === 'a' && !isMinuteMode(current)) return modeFromKey(modeKey({ interval: current.interval, adjusted: !current.adjusted }));
  return undefined;
}

/** docked：今日走勢接在右邊的週期（dock-modes.ts）。 */
interface DeviceSettings { chosen?: string; pinned?: string[]; lockRight?: boolean; sync?: boolean; docked?: string[] }
/** 今日走勢接在哪些週期是整台裝置一份：一個面板改了，開著的其他 K 線面板一起換。 */
const dockListeners = new Set<() => void>();
/** 「拖到最新一根就停住」是整台裝置一份：一個面板改了，開著的其他 K 線面板一起換。 */
const lockListeners = new Set<(on: boolean) => void>();
/** 停住時右邊不留空位；不停住時照原本留 4 根的空位，可以一直往右拖。 */
const timeScaleLock = (on: boolean) => ({ fixRightEdge: on, rightOffset: on ? 0 : 4 });
/** 手機最多放大到一根 K 棒 40px（一般 6px）。 */
const PHONE_MAX_BAR_SPACING = 40;
/** 長按多久才出那一塊（毫秒，和圖表庫開十字線追蹤的時間一樣）與按住時手指可以偏多少（px）。 */
const LONG_PRESS = 240;
const HOLD_SLOP = 8;
/** 電腦版成交量那一格佔 K 線那一格的比例（💡 草稿 P07 約 1：5）。 */
const VOLUME_STRETCH = 0.2;
type PanelSettings = Record<string, { chosen: string; used: number }>;
/** 讀裝置上存的設定：不是物件（壞掉、被別的版本寫成別的東西）就用預設的。 */
const readJson = <T extends object>(key: string, fallback: T): T => {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? v as T : fallback;
  } catch { return fallback; }
};
const writeJson = (key: string, value: unknown) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 存不了也照常 */ } };
/** 同一頁的電腦版 K 線（第 5 段）：同步開關整台裝置一份，存在這台裝置的設定裡（沒存過是開著）。 */
const syncGroup = createSyncGroup({
  load: () => readJson<DeviceSettings>(KEY, {}).sync !== false,
  save: (on) => writeJson(KEY, { ...readJson<DeviceSettings>(KEY, {}), sync: on }),
});
/** 使用者拖動、縮放之後多久內，圖的範圍變了算是使用者動的（毫秒；觸控放開後還會慣性捲一下）。 */
const USER_MOVE_MS = 1000;
/** 捲到最新的動畫（約 0.4 秒）最多等多久就不再算「正在捲」（被打斷、沒捲到時的保險）。 */
const LATEST_MS = 1500;

const createKline: PanelFactory<HTMLElement> = (context: PanelContext<HTMLElement>): Panel => {
  const root = context.element;
  // 手機：週期列是文字加底線、右邊的價格軸窄一點（字小一號）、現價與等待中的提醒標在軸上（tags.ts）
  const phone = context.layout === 'phone';
  root.classList.add('kl');
  root.classList.toggle('kl-phone', phone);
  const bar = document.createElement('div');
  bar.className = 'kl-bar';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', '週期');
  const holder = document.createElement('div');
  holder.className = 'kl-chart';
  holder.setAttribute('role', 'img');
  // 點圖就把焦點放到這個面板，快捷鍵才收得到（不會跑到別的面板）。
  holder.tabIndex = 0;
  const status = document.createElement('div');
  status.className = 'kl-status';
  holder.append(status);
  // 日 K 只有最近幾個月時寫原因（美股；圖的左下角）
  const dailyNote = document.createElement('div');
  dailyNote.className = 'kl-daily-note';
  dailyNote.setAttribute('role', 'note');
  holder.append(dailyNote);
  // 電腦版：標題列（週期列接在它的最後）、備註那一行、圖；手機照舊只有週期列與圖（手機的標題在報價面板）
  const head = phone ? undefined : createHead(context);
  // 圖與今天那一塊的外框（版面有這個能力才有，today.ts）
  const body = context.today ? document.createElement('div') : undefined;
  if (body) { body.className = 'kl-body'; body.append(holder); }
  if (head) {
    head.element.append(bar);
    root.append(head.element, head.note, body ?? holder);
  } else root.append(bar, holder);

  /** 同一頁的別張 K 線用的介面（電腦版才登記；sync.ts）。 */
  let member: SyncMember | undefined;
  const device = readJson<DeviceSettings>(KEY, {});
  const panels = readJson<PanelSettings>(PANEL_STORE, {});
  const panelChosen = panels[context.key]?.chosen;
  let chosen: ChartMode = modeFromKey(typeof panelChosen === 'string' ? panelChosen : undefined) ?? modeFromKey(typeof device.chosen === 'string' ? device.chosen : undefined) ?? modeFromKey(DEFAULT_MODE)!;
  const infos: readonly IndicatorInfo[] = context.data.indicators();
  /** 能疊在 K 線上的指標（輸出都畫在主圖）。 */
  const overlayInfos = infos.filter((x) => x.outputs.length > 0 && x.outputs.every((o) => o.place === 'overlay'));
  const settings = context.settings;
  let lines: Line[] = loadLines(settings, infos, lineGroup(chosen));
  /** 這個週期的線被別台（或這台的另一個面板）改了：重讀、重畫。 */
  const onLinesChanged = () => {
    lines = loadLines(settings, infos, lineGroup(chosen));
    if (!linesBox.hidden) renderLines();
    if (current && !isMinuteMode(chosen) && warmupFor(lines, infos) > warmRequested) void load(undefined, true);
    else void drawAll();
  };
  let offLines = settings.onChange(linesSetting(lineGroup(chosen)), onLinesChanged);
  const readPinned = (d: DeviceSettings) => (Array.isArray(d.pinned) ? d.pinned.filter((k) => typeof k === 'string' && modeFromKey(k)) : [...DEFAULT_PINNED]);
  let pinned: string[] = readPinned(device);
  let lockRight = device.lockRight !== false;
  const readDocked = () => readDockModes(readJson<DeviceSettings>(KEY, {}).docked, (k) => modeFromKey(k) !== undefined);
  let docked = readDocked();
  /** 照裝置上最新的清單改這一格。 */
  const setDocked = (key: string, on: boolean) => {
    const rest = readDocked().filter((k) => k !== key);
    save({ docked: on ? [...rest, key] : rest });
    for (const fn of [...dockListeners]) fn();
  };
  /** 只寫這次改到的欄位：寫之前重讀一次，同一台裝置的其他 K 線面板也在寫這兩個鍵（不把別的面板剛改的釘選蓋回舊的）。 */
  const save = (patch: DeviceSettings) => {
    writeJson(KEY, { ...readJson<DeviceSettings>(KEY, {}), ...patch });
    if (patch.chosen === undefined) return;
    const all = readJson<PanelSettings>(PANEL_STORE, {});
    all[context.key] = { chosen: patch.chosen, used: Date.now() };
    const keep = Object.entries(all).filter(([, v]) => typeof v === 'object' && v !== null && Number.isFinite(v.used))
      .sort((a, b) => b[1].used - a[1].used).slice(0, PANELS_MAX);
    writeJson(PANEL_STORE, Object.fromEntries(keep));
  };

  /** fromSync：同步中別張換了週期、這張跟著換（不再告訴別張）。 */
  const choose = (m: ChartMode, input: SwitchInput, fromSync = false) => {
    if (modeKey(m) === modeKey(chosen)) return;
    chosen = m;
    if (member && !fromSync) syncGroup.modeChanged(member, modeKey(chosen));
    save({ chosen: modeKey(chosen) });
    lines = loadLines(settings, infos, lineGroup(chosen));
    offLines();
    offLines = settings.onChange(linesSetting(lineGroup(chosen)), onLinesChanged);
    if (!linesBox.hidden) renderLines();
    renderBar();
    dockBox?.refresh();
    if (current && !fromSync) context.perf.begin(current, input);
    today?.fitsChanged(); // 圖上還沒有東西時照選的週期（有的話等新的畫好，load）
    void load();
  };

  /**
   * 選了週期之後焦點要留在這個面板裡：點的是正在看的週期（不重建）、選單收起來藏住了按鈕、或瀏覽器點按鈕本來就不給焦點
   * （Safari），焦點都會掉到 <body>，快捷鍵就收不到。這幾種情況把焦點放到圖上。
   */
  const keepFocus = () => {
    const a = document.activeElement;
    if (!(a instanceof HTMLElement) || !root.contains(a) || (more.hidden && more.contains(a))) holder.focus({ preventScroll: true });
  };

  const modeButton = (m: ChartMode, attr: 'mode' | 'moreMode') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = m.label;
    b.dataset[attr] = modeKey(m);
    b.setAttribute('aria-pressed', String(modeKey(m) === modeKey(chosen)));
    b.addEventListener('pointerup', (e) => { if (e.button === 0) { closeMore(); choose(m, { timeStamp: e.timeStamp, kind: 'pointer', repeat: false }); keepFocus(); } });
    b.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); closeMore(); choose(m, { timeStamp: e.timeStamp, kind: 'key', repeat: e.repeat }); keepFocus(); } });
    return b;
  };

  // 「更多」：全部的週期（每個旁邊一顆 ☆ 釘選）與自訂。
  const moreButton = document.createElement('button');
  moreButton.type = 'button';
  moreButton.className = 'kl-more-toggle';
  moreButton.textContent = '更多';
  moreButton.setAttribute('aria-expanded', 'false');
  const more = document.createElement('div');
  more.className = 'kl-more';
  more.hidden = true;
  // 不是會擋住畫面其他地方的對話框，是一組展開的按鈕：用 group，「更多」按鈕的 aria-expanded 說開著沒有。
  more.setAttribute('role', 'group');
  more.setAttribute('aria-label', '更多週期');
  more.id = `kl-more-${context.key}`;
  moreButton.setAttribute('aria-controls', more.id);
  const moreList = document.createElement('div');
  moreList.className = 'kl-more-list';
  const custom = document.createElement('form');
  custom.className = 'kl-custom';
  const customInput = document.createElement('input');
  customInput.type = 'text';
  customInput.inputMode = 'numeric';
  customInput.setAttribute('aria-label', '自訂分鐘數');
  customInput.placeholder = `1～${MAX_MINUTE_INTERVAL}`;
  const customGo = document.createElement('button');
  customGo.type = 'submit';
  customGo.textContent = '確定';
  const customError = document.createElement('div');
  customError.className = 'kl-custom-error';
  customError.setAttribute('role', 'status');
  customError.id = `kl-custom-error-${context.key}`;
  customInput.setAttribute('aria-describedby', customError.id);
  custom.append('自訂 ', customInput, ' 分 ', customGo, customError);
  // 拖到最新一根要不要停住（使用者 2026-12-09：預設停住，可以改）
  const lockLabel = document.createElement('label');
  lockLabel.className = 'kl-lock';
  const lockBox = document.createElement('input');
  lockBox.type = 'checkbox';
  lockBox.checked = lockRight;
  lockBox.dataset.testid = 'kline-lock-right';
  lockLabel.append(lockBox, ' 拖到最新一根就停住');
  lockBox.addEventListener('change', () => {
    save({ lockRight: lockBox.checked });
    for (const fn of lockListeners) fn(lockBox.checked);
  });
  more.append(moreList, custom, lockLabel);
  custom.addEventListener('submit', (e) => {
    e.preventDefault();
    const parsed = parseCustomMinutes(customInput.value);
    if (!parsed.ok) { customError.textContent = parsed.reason; customInput.setAttribute('aria-invalid', 'true'); return; }
    customError.textContent = '';
    customInput.removeAttribute('aria-invalid');
    closeMore();
    choose(minuteMode(parsed.minutes), { timeStamp: e.timeStamp, kind: 'pointer', repeat: false });
    keepFocus();
  });
  const closeMore = () => { more.hidden = true; moreButton.setAttribute('aria-expanded', 'false'); };
  moreButton.addEventListener('click', () => {
    more.hidden = !more.hidden;
    moreButton.setAttribute('aria-expanded', String(!more.hidden));
    if (!more.hidden) { closeLines(); closeDots(); customError.textContent = ''; customInput.removeAttribute('aria-invalid'); renderMore(); }
  });

  const renderMore = () => {
    moreList.replaceChildren(...MODES.map((m) => {
      const row = document.createElement('div');
      row.className = 'kl-more-row';
      const pin = document.createElement('button');
      pin.type = 'button';
      pin.className = 'kl-pin';
      const on = pinned.includes(modeKey(m));
      pin.textContent = on ? '★' : '☆';
      pin.dataset.pin = modeKey(m);
      pin.setAttribute('aria-pressed', String(on));
      pin.setAttribute('aria-label', `${on ? '拿掉釘選' : '釘選'}：${m.label}`);
      pin.addEventListener('click', () => {
        // 照裝置上最新的釘選改（另一個 K 線面板可能剛改過）
        const latest = readPinned(readJson<DeviceSettings>(KEY, {}));
        pinned = on ? latest.filter((k) => k !== modeKey(m)) : MODES.map(modeKey).filter((k) => k === modeKey(m) || latest.includes(k));
        save({ pinned });
        renderBar();
      });
      row.append(modeButton(m, 'moreMode'), pin);
      return row;
    }));
  };

  // 「均線」：這個週期的線（docs/tasks/ma-lines.md 3.7）。一列一條：顏色、種類、參數、顯示或藏起來、刪除；下面加一條、恢復預設。
  const linesButton = document.createElement('button');
  linesButton.type = 'button';
  linesButton.className = 'kl-lines-toggle';
  linesButton.textContent = '均線';
  linesButton.setAttribute('aria-expanded', 'false');
  const linesBox = document.createElement('div');
  linesBox.className = 'kl-lines';
  linesBox.hidden = true;
  linesBox.setAttribute('role', 'group');
  linesBox.id = `kl-lines-${context.key}`;
  linesButton.setAttribute('aria-controls', linesBox.id);
  const linesTitle = document.createElement('div');
  linesTitle.className = 'kl-lines-title';
  linesTitle.id = `kl-lines-title-${context.key}`;
  linesBox.setAttribute('aria-labelledby', linesTitle.id);
  const linesList = document.createElement('div');
  linesList.className = 'kl-lines-list';
  const linesError = document.createElement('div');
  linesError.className = 'kl-lines-error';
  linesError.setAttribute('role', 'status');
  const addLine = document.createElement('button');
  addLine.type = 'button';
  addLine.className = 'kl-line-add';
  addLine.textContent = '＋ 加一條';
  const resetLines = document.createElement('button');
  resetLines.type = 'button';
  resetLines.className = 'kl-line-reset';
  resetLines.textContent = '恢復預設';
  const linesActions = document.createElement('div');
  linesActions.className = 'kl-lines-actions';
  linesActions.append(addLine, resetLines);
  linesBox.append(linesTitle, linesList, linesActions, linesError);
  /** 收起打開著的「顏色與粗細」那一塊。 */
  const closeStyle = () => {
    styling = undefined;
    linesList.querySelector('.kl-line-style')?.remove();
    linesList.querySelector('.kl-line-swatch[aria-expanded="true"]')?.setAttribute('aria-expanded', 'false');
  };
  const closeLines = () => { linesBox.hidden = true; closeStyle(); linesButton.setAttribute('aria-expanded', 'false'); };
  const toggleLines = () => {
    if (!linesBox.hidden) { closeLines(); return; }
    linesBox.hidden = false;
    linesButton.setAttribute('aria-expanded', 'true');
    closeMore();
    linesError.textContent = '';
    renderLines();
  };
  // 電腦版：週期列右邊的「⋯」（草稿 P07）打開 K 線的設定清單，先只有「均線設定」（指標包做好時加在這裡；第 4 段第 6 點）
  const dotsButton = document.createElement('button');
  dotsButton.type = 'button';
  dotsButton.className = 'kl-dots';
  dotsButton.textContent = '⋯';
  dotsButton.setAttribute('aria-label', 'K 線設定');
  dotsButton.setAttribute('aria-expanded', 'false');
  const dotsMenu = document.createElement('div');
  dotsMenu.className = 'kl-dots-menu';
  dotsMenu.hidden = true;
  dotsMenu.setAttribute('role', 'group');
  dotsMenu.setAttribute('aria-label', 'K 線設定');
  dotsMenu.id = `kl-dots-${context.key}`;
  dotsButton.setAttribute('aria-controls', dotsMenu.id);
  const closeDots = () => { dotsMenu.hidden = true; dotsButton.setAttribute('aria-expanded', 'false'); };
  dotsButton.addEventListener('click', () => {
    dotsMenu.hidden = !dotsMenu.hidden;
    dotsButton.setAttribute('aria-expanded', String(!dotsMenu.hidden));
    if (!dotsMenu.hidden) closeMore();
  });
  // 今日走勢接在哪些週期（版面有這個能力才有）：清單是固定的週期，加上自訂而且正在看或勾過的
  const dockBox = context.today ? createDockBox(`kl-dock-${context.key}`, {
    modes: () => [...MODES, ...[...new Set([modeKey(chosen), ...docked])].map(modeFromKey).filter((m): m is ChartMode => !!m && !MODES.includes(m))].map((m) => ({ key: modeKey(m), label: m.label })),
    checked: () => docked,
    change: setDocked,
  }) : undefined;
  if (!phone) {
    linesButton.textContent = '均線設定';
    dotsMenu.append(linesButton, ...(dockBox ? [dockBox.button] : []));
  }
  dockBox?.button.addEventListener('click', () => { closeDots(); closeMore(); closeLines(); dockBox.open(); dotsButton.focus({ preventScroll: true }); });
  linesButton.addEventListener('click', () => { closeDots(); toggleLines(); if (!phone) linesHome.focus({ preventScroll: true }); });
  // 手機：週期列放不下「均線」，收進「更多」的最下面（使用者 2026-12-12）；關掉均線面板時焦點回到「更多」（電腦版回到「⋯」）
  const linesHome = phone ? moreButton : dotsButton;
  if (phone) {
    const entry = document.createElement('button');
    entry.type = 'button';
    entry.className = 'kl-more-lines';
    entry.textContent = '均線設定';
    entry.setAttribute('aria-controls', linesBox.id);
    // 「更多」收起來時按鈕跟著藏住，焦點放回「更多」：Esc 收得起均線面板
    entry.addEventListener('click', () => { closeMore(); toggleLines(); linesHome.focus({ preventScroll: true }); });
    more.append(entry);
  }

  /** 改了這個週期的線：存起來、重畫（要的暖機變多時重拿 K 線）。 */
  const changeLines = (next: Line[] | undefined) => {
    // 存了之後 onChange 會叫 onLinesChanged（重讀、重畫）
    saveLines(settings, lineGroup(chosen), next);
  };
  const infoOf = (id: string) => overlayInfos.find((x) => x.id === id);
  const paramsFor = (info: IndicatorInfo, keep: Line['params']): Line['params'] =>
    Object.fromEntries(info.params.map((p) => [p.id, Object.hasOwn(keep, p.id) && paramOk(p, keep[p.id]) ? keep[p.id]! : p.default]));

  /**
   * 線的清單：列數、每列的種類與參數個數都沒變時（改根數、藏、別台改了值）就地改字，不重建：
   * 改了根數直接點「藏」時，輸入框失焦先存一次，這時重建會把正要按的按鈕換掉，那一下就沒了。
   * 要重建時（加、刪、換了參數不同的種類）焦點放回同一列的同一個控制項，不掉到 <body>（快捷鍵、Esc 掛在這個面板上）。
   */
  const numericParams = (id: string) => (infoOf(id)?.params ?? []).filter((p) => p.type === 'integer' || p.type === 'number');
  const linesTitleText = () => `${chosen.adjusted ? chosen.label.replace('還原', '') : chosen.label} 的均線`;
  const patchLines = (): boolean => {
    const rows = [...linesList.querySelectorAll<HTMLElement>('.kl-line-row')];
    if (rows.length !== lines.length) return false;
    const same = lines.every((line, n) => {
      const row = rows[n]!;
      return row.querySelector('select')?.value === line.indicator && row.querySelectorAll('.kl-line-param').length === numericParams(line.indicator).length;
    });
    if (!same) return false;
    linesTitle.textContent = linesTitleText();
    lines.forEach((line, n) => {
      const row = rows[n]!;
      const name = lineLabel(line, infos);
      paintSwatch(row.querySelector<HTMLElement>('.kl-line-swatch')!, line, n);
      const pop = row.nextElementSibling;
      if (pop?.matches('.kl-line-style')) {
        // 焦點留在剛按的那一顆（換掉之後照名稱找回來）
        const label = pop.contains(document.activeElement) ? document.activeElement!.getAttribute('aria-label') : null;
        const next = styleBox(line, n);
        pop.replaceWith(next);
        if (label) next.querySelector<HTMLElement>(`button[aria-label="${label}"]`)?.focus({ preventScroll: true });
      }
      row.querySelector('select')!.setAttribute('aria-label', `種類：${name}`);
      const inputs = row.querySelectorAll<HTMLInputElement>('.kl-line-param');
      numericParams(line.indicator).forEach((p, j) => {
        const input = inputs[j]!;
        const v = String(line.params[p.id] ?? p.default);
        // 正在打的那一格不蓋掉（值一樣時本來就不用換）
        if (document.activeElement !== input) input.value = v;
        input.defaultValue = v;
        input.setAttribute('aria-label', `${p.title ?? p.id}：${name}`);
      });
      const eye = row.querySelector<HTMLElement>('.kl-line-hide')!;
      eye.textContent = line.hidden ? '顯示' : '藏';
      eye.setAttribute('aria-pressed', String(!!line.hidden));
      eye.setAttribute('aria-label', `${line.hidden ? '顯示' : '藏起來'}：${name}`);
      row.querySelector<HTMLElement>('.kl-line-remove')!.setAttribute('aria-label', `刪除：${name}`);
    });
    return true;
  };
  /** 每列最前面的一小段線：照這條的顏色與粗細畫，按了在下面打開顏色與粗細。 */
  const paintSwatch = (swatch: HTMLElement, line: Line, n: number) => {
    swatch.style.setProperty('--line-color', lineColor(colors, n, line));
    swatch.style.setProperty('--line-width', `${widthOf(line)}px`);
    swatch.setAttribute('aria-label', `顏色與粗細：${lineLabel(line, infos)}`);
  };
  /** 打開著顏色與粗細的是第幾列（一次一列）。 */
  let styling: number | undefined;
  const styleBox = (line: Line, n: number): HTMLElement => {
    const box = document.createElement('div');
    box.className = 'kl-line-style';
    const row = (cls: string, choices: readonly { label: string; on: boolean; pick: Partial<Line>; css: [string, string] }[]) => {
      const group = document.createElement('div');
      group.className = cls;
      for (const c of choices) {
        const b = document.createElement('button');
        b.type = 'button';
        b.title = c.label;
        b.setAttribute('aria-label', c.label);
        b.setAttribute('aria-pressed', String(c.on));
        b.style.setProperty(...c.css);
        b.addEventListener('click', () => changeLines(lines.map((x, i) => (i === n ? { ...x, ...c.pick } : x))));
        group.append(b);
      }
      return group;
    };
    box.append(
      row('kl-line-colors', Array.from({ length: LINE_COLORS }, (_, k) => ({ label: `第 ${k + 1} 色`, on: colorIndex(line, n) === k, pick: { color: k + 1 }, css: ['--line-color', paletteColor(colors, k)] }))),
      row('kl-line-widths', STROKES.map((w) => ({ label: `${w} 點`, on: widthOf(line) === w, pick: { width: w }, css: ['--line-width', `${w}px`] }))),
    );
    return box;
  };
  const CONTROLS = ['.kl-line-swatch', 'select', '.kl-line-param', '.kl-line-hide', '.kl-line-remove'];
  const renderLines = () => {
    if (patchLines()) return;
    // 加了、刪了（別台也可能刪）：第幾列對到的可能換了一條，收起顏色與粗細，不改錯條
    if (linesList.querySelectorAll('.kl-line-row').length !== lines.length) styling = undefined;
    const active = document.activeElement;
    const row = active instanceof HTMLElement && linesList.contains(active) ? active.closest<HTMLElement>('.kl-line-row') : null;
    const control = row ? CONTROLS.find((c) => active!.matches(c)) : undefined;
    const paramIndex = control === '.kl-line-param' ? [...row!.querySelectorAll('.kl-line-param')].indexOf(active!) : 0;
    paintLines();
    if (!row || !control) return;
    const rows = linesList.querySelectorAll<HTMLElement>('.kl-line-row');
    const same = linesList.querySelector<HTMLElement>(`.kl-line-row[data-line="${row.dataset.line}"]`) ?? rows[rows.length - 1];
    const target = same?.querySelectorAll<HTMLElement>(control)[paramIndex] ?? (addLine.disabled ? linesHome : addLine);
    target.focus({ preventScroll: true });
  };
  const paintLines = () => {
    linesTitle.textContent = linesTitleText();
    linesList.replaceChildren(...lines.flatMap((line, n) => {
      const row = document.createElement('div');
      row.className = 'kl-line-row';
      row.dataset.line = String(n);
      const name = lineLabel(line, infos);
      const swatch = document.createElement('button');
      swatch.type = 'button';
      swatch.className = 'kl-line-swatch';
      swatch.title = '顏色與粗細';
      swatch.setAttribute('aria-expanded', String(styling === n));
      paintSwatch(swatch, line, n);
      swatch.addEventListener('click', () => {
        styling = styling === n ? undefined : n;
        paintLines();
        linesList.querySelector<HTMLElement>(`.kl-line-row[data-line="${n}"] .kl-line-swatch`)?.focus({ preventScroll: true });
      });
      const kind = document.createElement('select');
      kind.setAttribute('aria-label', `種類：${name}`);
      for (const info of overlayInfos) {
        const o = document.createElement('option');
        o.value = info.id;
        o.textContent = info.short;
        o.title = info.title;
        o.selected = info.id === line.indicator;
        kind.append(o);
      }
      kind.addEventListener('change', () => {
        const info = infoOf(kind.value);
        if (!info) return;
        changeLines(lines.map((x, i) => (i === n ? { ...x, indicator: info.id, params: paramsFor(info, x.params) } : x)));
      });
      row.append(swatch, kind);
      const info = infoOf(line.indicator);
      for (const p of info?.params ?? []) {
        if (p.type !== 'integer' && p.type !== 'number') continue;
        const input = document.createElement('input');
        input.type = 'text';
        input.inputMode = p.type === 'integer' ? 'numeric' : 'decimal';
        input.className = 'kl-line-param';
        input.value = String(line.params[p.id] ?? p.default);
        input.defaultValue = input.value; // Esc 時換回這個，不存打到一半的
        input.setAttribute('aria-label', `${p.title ?? p.id}：${name}`);
        input.addEventListener('change', () => {
          const t = input.value.trim();
          const v = t === '' ? Number.NaN : Number(t);
          if (!paramOk(p, v)) {
            linesError.textContent = `${p.title ?? p.id}要是 ${p.min ?? ''}～${p.max ?? ''} 的${p.type === 'integer' ? '整數' : '數字'}`;
            input.setAttribute('aria-invalid', 'true');
            return;
          }
          linesError.textContent = '';
          input.removeAttribute('aria-invalid');
          changeLines(lines.map((x, i) => (i === n ? { ...x, params: { ...x.params, [p.id]: v } } : x)));
        });
        row.append(input);
      }
      const eye = document.createElement('button');
      eye.type = 'button';
      eye.className = 'kl-line-hide';
      eye.textContent = line.hidden ? '顯示' : '藏';
      eye.setAttribute('aria-pressed', String(!!line.hidden));
      eye.setAttribute('aria-label', `${line.hidden ? '顯示' : '藏起來'}：${name}`);
      eye.addEventListener('click', () => changeLines(lines.map((x, i) => {
        if (i !== n) return x;
        const { hidden: _hidden, ...rest } = x;
        return x.hidden ? rest : { ...rest, hidden: true as const };
      })));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'kl-line-remove';
      remove.textContent = '✕';
      remove.setAttribute('aria-label', `刪除：${name}`);
      remove.addEventListener('click', () => changeLines(lines.filter((_, i) => i !== n)));
      row.append(eye, remove);
      return styling === n ? [row, styleBox(line, n)] : [row];
    }));
    addLine.disabled = lines.length >= MAX_LINES || overlayInfos.length === 0;
    addLine.title = lines.length >= MAX_LINES ? `最多 ${MAX_LINES} 條` : '';
  };
  addLine.addEventListener('click', () => {
    const info = overlayInfos[0];
    if (!info || lines.length >= MAX_LINES) return;
    changeLines([...lines, { indicator: info.id, params: paramsFor(info, {}) }]);
    linesList.querySelector<HTMLInputElement>('.kl-line-row:last-child .kl-line-param')?.focus();
  });
  resetLines.addEventListener('click', () => { linesError.textContent = ''; changeLines(undefined); });

  /** 工具列：釘選的週期（照 MODES 的順序），正在看的沒釘選就接在後面，再來是「更多」與均線。 */
  // 重建按鈕時焦點不能掉到 <body>：快捷鍵掛在這個面板上，焦點掉了就收不到（點一下「日」再按 2 要有用）。
  const renderBar = () => {
    const active = document.activeElement;
    const was = active instanceof HTMLElement && bar.contains(active) ? active : null;
    const shownModes = MODES.filter((m) => pinned.includes(modeKey(m)));
    if (!shownModes.some((m) => modeKey(m) === modeKey(chosen))) shownModes.push(chosen);
    // 連結圖示（第 5 段）放在週期列最前面：標題列太窄換行時跟著週期列一起換到下一行
    bar.replaceChildren(...(head ? [head.link] : []), ...shownModes.map((m) => modeButton(m, 'mode')), moreButton, more, ...(phone ? [] : [dotsButton, dotsMenu]), linesBox, ...(dockBox ? [dockBox.element] : []));
    if (!more.hidden) renderMore();
    if (!was || document.activeElement === was) return;
    const sameAs = (attr: string, value: string | undefined) => (value === undefined ? null : bar.querySelector<HTMLElement>(`[${attr}="${value}"]`));
    const target = sameAs('data-mode', was.dataset.mode ?? was.dataset.moreMode) ?? sameAs('data-pin', was.dataset.pin) ?? was;
    target.focus({ preventScroll: true });
    if (document.activeElement !== target) holder.focus({ preventScroll: true });
  };
  renderBar();

  // 點「更多」以外的地方就收起來。
  const onOutside = (e: PointerEvent) => {
    const t = e.target as Node;
    if (!more.hidden && !more.contains(t) && !moreButton.contains(t)) closeMore();
    if (!linesBox.hidden && !linesBox.contains(t) && !linesButton.contains(t)) closeLines();
    if (!dotsMenu.hidden && !dotsMenu.contains(t) && !dotsButton.contains(t)) closeDots();
    if (dockBox && !dockBox.element.contains(t)) dockBox.close();
  };
  document.addEventListener('pointerdown', onOutside);

  // 圖層要知道按鍵放開（Shift、Alt 放開時預覽換回來）；和 keydown 一樣跳過打字中的輸入框與換股清單
  root.addEventListener('keyup', (e) => {
    if (e.isComposing) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('.kl-pick, input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]), textarea, select, [contenteditable="true"]')) return;
    surface.keyUp(e);
  });
  // 快捷鍵：焦點在這個面板裡、不在輸入框，也沒按 Ctrl、⌘、Alt。
  root.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing) return;
    // 換股清單開著、焦點在清單裡：按鍵給清單（不換週期，查核 R1-S8）
    if (e.target instanceof Element && e.target.closest('.kl-pick')) return;
    const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
    if (plain && e.key === 'Escape' && !more.hidden) { closeMore(); moreButton.focus(); return; }
    if (plain && e.key === 'Escape' && !dotsMenu.hidden) { closeDots(); dotsButton.focus(); return; }
    if (plain && e.key === 'Escape' && dockBox && !dockBox.element.hidden) { dockBox.close(); dotsButton.focus(); return; }
    if (plain && e.key === 'Escape' && !linesBox.hidden) {
      // 打到一半的根數不存：換回原本的值再移開焦點（值沒變就不會觸發 change）
      const typing = document.activeElement;
      if (typing instanceof HTMLInputElement && typing.classList.contains('kl-line-param')) typing.value = typing.defaultValue;
      closeLines();
      linesHome.focus();
      return;
    }
    const target = e.target as HTMLElement | null;
    // 打字用的才算輸入框：勾了「均線」之後焦點在勾選框上，快捷鍵照樣要有用
    if (target && (target.closest('input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]), textarea, select, [contenteditable="true"]'))) return;
    // 圖層先拿（畫線的 Delete、Esc、Ctrl＋Z）；用掉了就不當成換週期的快捷鍵
    if (surface.keyDown(e)) { e.preventDefault(); return; }
    if (!plain) return;
    const next = modeForKey(e.key, chosen);
    if (!next) return;
    e.preventDefault();
    choose(next, { timeStamp: e.timeStamp, kind: 'key', repeat: e.repeat });
  });

  let colors = readChartStyle(root);
  const chart: IChartApi = createChart(holder, {
    autoSize: true,
    layout: { attributionLogo: false },
    // 拖到最新一根就停住，右邊不留未來的空位（使用者 2026-12-09，「更多」裡可以關掉）：fixRightEdge 讓右邊最多到最後一根
    // 手機的個股頁一開始藏著（寬 0）：圖表預設的最大 K 棒間距是寬度的一半，藏著時被夾成 0，顯示後 K 棒擠成一條線，所以手機給固定的上限
    timeScale: { ...timeScaleLock(lockRight), ...(phone ? { maxBarSpacing: PHONE_MAX_BAR_SPACING } : { tickMarkFormatter: (time: Time, kind: number) => (typeof time === 'number' ? tickLabel(time, kind) : null) }) },
    crosshair: { mode: CrosshairMode.Normal },
    // 十字線的時間標籤寫那一根真的時間（週 K、月 K 的格子放在週一、1 號，第 5 段）：分 K 寫日期加時刻（12/14 09:40），日 K 以上只寫日期
    // （press.ts；手機草稿 P09，電腦版 P10 照用）。電腦版時間軸的刻度寫中文的月（3月，tickLabel）
    localization: { timeFormatter: (time: Time) => (typeof time !== 'number' ? String(time) : axisTime(realTime(time), chosen.interval)) },
    // 價格區間一直自動貼合畫面上的 K 棒（使用者 2026-12-12：往前滑看歷史時 K 棒不要跑到太上面或太下面；電腦版第 4 段起電腦版也一樣）。
    // 圖表在拖價格軸時會關掉自動縮放（之後上下拖就整個移動、換股時新的那一檔可能整片在區間外），所以兩版都不讓價格軸被拖；
    // 手機上下拖交給頁面捲動，左右拖、兩指縮放、滾輪照樣看歷史。
    handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
    handleScale: { axisPressedMouseMove: { time: true, price: false }, axisDoubleClickReset: { time: true, price: false }, mouseWheel: true, pinch: true },
  });
  // 手機：在 K 線圖上左右拖是看歷史，不是個股頁的「往右滑回自選股」
  if (phone) holder.dataset.ownGesture = '';
  const candles: ISeriesApi<'Candlestick'> = chart.addSeries(CandlestickSeries, {});
  // 成交量：手機疊在 K 線那一格的下緣；電腦版在 K 線下面自己的一格（共用時間軸與十字線；副圖之後接在它下面，第 4 段第 5 點）
  const volume: ISeriesApi<'Histogram'> = chart.addSeries(HistogramSeries, { priceScaleId: 'vol', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false }, phone ? 0 : 1);
  if (phone) chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
  else {
    chart.priceScale('vol', 1).applyOptions({ scaleMargins: { top: 0.15, bottom: 0 } });
    // K 線那一格也要寫明 1：圖表庫預設的比例不是 1，只設成交量那一格會變成約 1：10（第二輪查核 S1）
    chart.panes()[0]?.setStretchFactor(1);
    chart.panes()[1]?.setStretchFactor(VOLUME_STRETCH);
  }
  const lineOptions = { lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false } as const;
  /** 第 n 條線（第一條輸出）畫在 slots[n]，建圖時就建好 MAX_LINES 個（不重建圖表）；指標有第二條以上的輸出時另外加在 extra，顏色跟著那條線。 */
  const slots: ISeriesApi<'Line'>[] = Array.from({ length: MAX_LINES }, () => chart.addSeries(LineSeries, lineOptions));
  const extra: { series: ISeriesApi<'Line'>; line: number }[] = [];
  /** 兩張 K 線對齊用的時間軸（第 5 段，看不見；只有電腦版會同步）。 */
  const axis: ISeriesApi<'Line'> | undefined = phone ? undefined : chart.addSeries(LineSeries, {
    visible: false, priceScaleId: 'kl-sync', lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false,
    autoscaleInfoProvider: () => null,
  });
  const legend = document.createElement('div');
  legend.className = 'kl-legend';
  legend.setAttribute('aria-hidden', 'true');
  // 電腦版：左上角第一行是線的值；游標停在 K 線上時第二行是十字線指到那一根的開高低收（info.ts，不寫日期：日期看時間軸的標籤）；
  // 成交量那一格的左上角寫「成交量」與那一根的量
  const info = phone ? undefined : document.createElement('div');
  const ohlc = document.createElement('div');
  const volLabel = document.createElement('div');
  if (info) {
    info.className = 'kl-info';
    info.setAttribute('aria-hidden', 'true');
    ohlc.className = 'kl-ohlc num';
    ohlc.dataset.testid = 'kline-info';
    volLabel.className = 'kl-vol-label num';
    volLabel.setAttribute('aria-hidden', 'true');
    info.append(legend, ohlc);
    holder.append(info, volLabel);
  } else holder.append(legend);
  // 手機：長按看那一根（press.ts）；圖表庫的追蹤模式在長按時出十字線，下一次點才收掉，「關閉」直接收
  const press = phone ? createPressBox(() => { held = false; chart.clearCrosshairPosition(); pointed = undefined; renderLegend(); }) : undefined;
  if (press) holder.append(press.element);
  // 只有長按才出那一塊（圖表庫輕點也會出十字線，那時不出）：按住 LONG_PRESS 毫秒、手指沒移開才算；下一次按下就收起來
  let held = false;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let holdFrom: { x: number; y: number } | undefined;
  const stopHold = () => { if (holdTimer !== undefined) clearTimeout(holdTimer); holdTimer = undefined; };
  const onTouchStart = (e: TouchEvent) => {
    if (!press || press.element.contains(e.target as Node)) return;
    stopHold();
    held = false;
    renderPress();
    if (e.touches.length !== 1) return;
    const t = e.touches[0]!;
    holdFrom = { x: t.clientX, y: t.clientY };
    holdTimer = setTimeout(() => { holdTimer = undefined; held = true; renderPress(); }, LONG_PRESS);
  };
  const onTouchMove = (e: TouchEvent) => {
    const t = e.touches[0];
    if (holdTimer !== undefined && holdFrom && t && Math.hypot(t.clientX - holdFrom.x, t.clientY - holdFrom.y) > HOLD_SLOP) stopHold();
  };
  if (press) {
    holder.addEventListener('touchstart', onTouchStart, { passive: true, capture: true });
    holder.addEventListener('touchmove', onTouchMove, { passive: true, capture: true });
    holder.addEventListener('touchend', stopHold, { passive: true, capture: true });
    holder.addEventListener('touchcancel', stopHold, { passive: true, capture: true });
  }
  // 換 rightOffset 會把畫面跳回最新一根：正在看舊的 K 棒（位置 < 0）時，換完捲回原處
  const onLock = (on: boolean) => {
    lockRight = on;
    lockBox.checked = on;
    const ts = chart.timeScale();
    const pos = ts.scrollPosition();
    ts.applyOptions(timeScaleLock(on));
    if (pos < 0) ts.scrollToPosition(pos, false);
  };
  lockListeners.add(onLock);
  const onDocked = () => { docked = readDocked(); dockBox?.refresh(); today?.fitsChanged(); };
  if (dockBox) dockListeners.add(onDocked);
  // 最右邊、最左邊看到哪裡（邏輯位置，最後一根是 bars.length - 1）：測試讀它確認拖不過最新一根、K 棒沒有擠成一條線
  /** 別張叫這張看的範圍，還沒套上（第 5 段）。 */
  let showing: { from: number; to: number } | undefined;
  /**
   * 那個要求兩個畫面後還沒套上就作廢（查核 R4-M1）：圖表有時把它丟掉（例如和捲到最新同一個畫面），之後不會回報，
   * 留著的話 range() 一直回那個要求，別張以為這張已經對好、再也不叫它。
   */
  let showingFrame = 0;
  /**
   * 這張正在捲到最新（換檔、換週期、別張叫它；查核 R6-M1）：捲到了、使用者動了圖、別張叫它看某一段時放掉。
   * 同步重算對齊時，正在捲的這張不能把半路的位置當成要看的日期（套過去會停住動畫）。
   */
  let latestIntent = false;
  let latestTimer = 0;
  const atLatest = () => {
    const ts = chart.timeScale();
    return ts.scrollPosition() >= (ts.options().rightOffset ?? 0) - 0.01;
  };
  const goLatest = () => {
    chart.timeScale().scrollToRealTime();
    latestIntent = !atLatest();
    clearTimeout(latestTimer);
    // 保險：動畫約 0.4 秒，被別的東西打斷、沒捲到也不一直掛著
    if (latestIntent) latestTimer = window.setTimeout(() => { latestIntent = false; }, LATEST_MS);
  };
  /** 正在把這張的資料交給圖表（新的一根、整段重畫、拿到新的一段）。 */
  let growing = false;
  const quietly = (draw: () => void) => { growing = true; try { draw(); } finally { growing = false; } };
  /** 看到的第一格、最後一格（給測試讀的）。 */
  const markEdges = () => {
    const range = chart.timeScale().getVisibleLogicalRange();
    holder.dataset.rightEdge = range ? range.to.toFixed(2) : '';
    holder.dataset.leftEdge = range ? range.from.toFixed(2) : '';
    // 看到的第一格、最後一格的時間（第 5 段的測試讀：兩張同步時看的是同一段日期）
    const ts = chart.timeScale().getVisibleRange();
    holder.dataset.fromTime = ts ? String(ts.from) : '';
    holder.dataset.toTime = ts ? String(ts.to) : '';
  };
  chart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
    markEdges();
    if (latestIntent && atLatest()) latestIntent = false;
    // 別張叫這張看的範圍（showRange）在下一個畫面才套上，那時才回報：是套上去的那一次就不再傳回去
    // （不然剛動過滑鼠的這張會被當成使用者拖的，反過來蓋掉別張，例如蓋掉別張正在捲到最新）
    const asked = showing;
    showing = undefined;
    if (asked && range && Math.abs(range.from - asked.from) < 0.01 && Math.abs(range.to - asked.to) < 0.01) return;
    // 這張自己換資料（新的一根、整段重畫、拿到新的一段）時圖表自己移的那一下：別張還沒重算對齊，不能拿別張舊的範圍
    // 把這張拉回去（那個要求下一個畫面才套上，會蓋掉重算之後對好的；查核 R1-M1、R2-M1）。接著的 dataChanged 重算對齊、再照以誰為準的那一張對齊
    if (growing) return;
    // 同步中：使用者拖動、縮放的，別張看同一段；不是使用者動的（換資料、捲到最新、大小變了），和以誰為準的那一張對齊
    if (member) syncGroup.moved(member, pressed || performance.now() < userUntil);
  });
  /** 使用者正按著圖、或剛動過（USER_MOVE_MS 內）：這時候範圍變了算是使用者動的。 */
  let pressed = false;
  let userUntil = 0;
  const touched = () => { userUntil = performance.now() + USER_MOVE_MS; latestIntent = false; };
  const onPress = () => { pressed = true; touched(); };
  const onRelease = () => { if (pressed) { pressed = false; touched(); } };
  holder.addEventListener('pointerdown', onPress);
  window.addEventListener('pointerup', onRelease);
  window.addEventListener('pointercancel', onRelease);
  holder.addEventListener('wheel', touched, { passive: true });
  holder.addEventListener('dblclick', touched);
  // 滾輪、兩指縮放（使用者 2026-12-15，草稿 P10）：畫面看得到最新那一根時，以最新那一根為準、貼住右邊縮放，游標在哪都一樣
  // （圖表庫的 rightBarStaysOnScroll：縮放時右邊留的空位不變）；拖去看歷史時照圖表庫以游標為中心縮放。
  // 在圖表庫處理之前（capture）照現在看到的範圍切換；同步中別張照縮放後的範圍跟著（sync.ts）。
  let anchoredRight = false;
  const anchorLatest = () => {
    const range = chart.timeScale().getVisibleLogicalRange();
    const on = !!range && slotCount > 0 && range.to >= slotCount - 1;
    if (on === anchoredRight) return;
    anchoredRight = on;
    chart.timeScale().applyOptions({ rightBarStaysOnScroll: on });
  };
  holder.addEventListener('wheel', anchorLatest, { capture: true, passive: true });
  holder.addEventListener('touchstart', anchorLatest, { capture: true, passive: true });
  // 游標離開這張：同步中別張的十字線也收起來
  const onLeave = () => { if (member) syncGroup.crosshairMoved(member, undefined); };
  holder.addEventListener('pointerleave', onLeave);
  // 這張的大小變了（拖分隔線、加了一塊、視窗縮放）：圖表照原本的 K 棒寬度重排，看到的範圍會變；同步中重新跟最後動過的那一張對齊。
  // 圖表自己也在 ResizeObserver 裡改大小，等下一個畫面再對
  let resizeFrame = 0;
  const syncResize = !phone && typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
    cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => { if (member) syncGroup.moved(member, false); });
  }) : undefined;
  syncResize?.observe(holder);
  /** 第 n 條線交給圖表的顏色與粗細（圖表庫的型別只寫 1～4 的整數，畫的時候照數字乘像素比，0.5 可以）。 */
  const seriesStyle = (n: number) => ({ color: lineColor(colors, n, lines[n]), lineWidth: widthOf(lines[n]) as LineWidth });
  /** 樣子沒變的不交（每交一次圖表就整個重畫）。 */
  const paintSeries = () => {
    slots.forEach((x, n) => {
      const next = seriesStyle(n);
      const now = x.options();
      if (now.color !== next.color || now.lineWidth !== next.lineWidth) x.applyOptions(next);
    });
  };
  /** 把顏色與字交給圖表（建好時與換主題時；換主題不重建圖表，canvas 還是同一個）。 */
  const paint = () => {
    const c = colors;
    chart.applyOptions({
      grid: { vertLines: { color: c.grid }, horzLines: { color: c.grid } },
      rightPriceScale: { borderColor: c.border },
      timeScale: { borderColor: c.border },
      layout: { background: { type: ColorType.Solid, color: c.background }, textColor: c.text, fontFamily: c.font, fontSize: phone ? Math.round(pixels(c.fontSize) * 0.85) : pixels(c.fontSize), panes: { separatorColor: c.border, separatorHoverColor: c.grid, enableResize: false } },
    });
    candles.applyOptions({ upColor: c.up, downColor: c.down, borderUpColor: c.up, borderDownColor: c.down, wickUpColor: c.up, wickDownColor: c.down });
    paintSeries();
    for (const x of extra) x.series.applyOptions(seriesStyle(x.line));
    // 十字線在時間軸上的標籤用看起來半透明的重點色（疊在圖的底色上），不要太重（使用者 2026-12-15，電腦版照用）
    chart.applyOptions({ crosshair: { vertLine: { labelBackgroundColor: blend(c.accent, c.background, 0.45) } } });
  };
  paint();

  let current: InstrumentId | undefined;
  // 圖表自己的現價標籤關掉（改用 tags.ts 的），現價的橫線改成點線；電腦版和手機一樣（第 4 段第 4 點）
  candles.applyOptions({ lastValueVisible: false, priceLineVisible: false });
  const tags = createPriceTags({ context, holder, chart, candles, current: () => current, bars: () => bars, decimals: () => decimals, accent: () => colors.accent, time: (start, id) => slotTime(start, id), extend: (list) => today?.setLines(list) });
  let today: Today | undefined;
  // 圖面（畫線第 3 段）：一層拿走這一下時收掉十字線（同步中別張的也收）與手機長按那一塊
  const surface = createSurface(chart, candles, root, holder, phone ? 'phone' : 'desktop', {
    claimed: () => {
      stopHold();
      held = false;
      chart.clearCrosshairPosition();
      press?.hide();
      if (member) syncGroup.crosshairMoved(member, undefined);
      setPointed(undefined, undefined);
    },
    logicals: () => {
      // 同步的空格（第 5 段）：圖上的格子是自己的時間與對齊用的時間合起來（圖表照全部的序列排），自己第 i 根在第幾格
      // 用圖上畫的那一檔（換股後新的資料還沒到時，圖上還是舊的那一檔）
      const id = shown ? shown.split('|')[0] as InstrumentId : undefined;
      const p = axisDrawn;
      if (!id || !p) return undefined;
      const own = ownTimes(id);
      const all = [...new Set([...own, ...p])].sort((a, b) => a - b);
      if (all.length === own.length) return undefined;
      const at = new Map(all.map((t, i) => [t, i]));
      return own.map((t) => at.get(t)!);
    },
    today: () => today?.view(),
  });
  /** 交給圖面的資料（畫好的那一檔、那個週期）。 */
  const surfaceData = (id: InstrumentId): SurfaceData => {
    const m = modeFromKey(shown.split('|')[1]) ?? chosen;
    return { instrument: id, interval: m.interval, adjusted: m.adjusted, ...(rolls ? { rolls } : {}), priceDecimals: decimals, bars };
  };
  const toSurface = (change: SurfaceChange) => {
    const id = current;
    surface.setData(id && shown.startsWith(`${id}|`) ? surfaceData(id) : undefined, change);
  };
  let unwatchQuote = () => {};
  let token = 0;
  let bars: Bar[] = [];
  /** 這張圖照哪幾次換月調平的（期貨近月才有；rolls.ts）。 */
  let rolls: readonly ContinuousRoll[] | undefined;
  /** 圖上有換月的那幾根。 */
  let marks = new Map<Micros, RollMark>();
  let marksKey: unknown[] = [];
  const rollLines = createRollLines(chart, candles, () => colors.text);
  /** 圖上現在畫的是哪一檔、哪個週期（換檔或換週期、新的資料還沒到時，跳動的 K 棒不能改到舊的圖）。 */
  let shown = '';
  let decimals = 2;
  /** 價格軸、十字線與均線的值寫到第幾位（美股存 4 位、寫 2 位；其他市場和 decimals 一樣）。 */
  let shownPlaces = 2;
  let offBar = () => {};
  let offAction = () => {};
  let linesFrame = 0;
  /** 範圍以前、只給線暖機的 K 棒（日、週、月；load 拿的），與當時要了幾根（線改了要得更多才重拿）。 */
  let warm: Bar[] = [];
  let warmRequested = 0;
  /** 每條顯示中的線算出來的值（和 bars 對齊），左上角用。 */
  let lineValues: { n: number; label: string; values: Float64Array }[] = [];
  /** 十字線指到的那一根（bars 的位置）；沒指時 undefined，左上角寫最後一根。 */
  let pointed: number | undefined;
  /** 十字線指到的是空的一格（同步對齊時這一檔沒有交易的時間，第 5 段）：那個時間；不是時 undefined。 */
  let pointedGap: number | undefined;

  /**
   * 一根 K 棒放在圖上的哪個時間：電腦版的週 K、月 K 放在那一週的星期一、那個月的 1 號（第 5 段，查核 R1-M2）。
   * 週 K、月 K 的 start 是期間裡第一個交易日，兩檔可能不同（一檔週一停牌，它的那一週從週二開始），照 start 放兩張比較時
   * 同一週會變成兩格。左上角與十字線的時間標籤照樣寫那一根真的第一個交易日。手機照舊用 start（只有一張，不用對齊）。
   */
  const slotTime = (start: Micros, id: InstrumentId): number => {
    const mode = shown.split('|')[1] ?? '';
    const t = chartTime(start, id, intervalOfKey(mode));
    const unit = phone ? '' : mode.startsWith('1mo') ? 'mo' : mode.startsWith('1w') ? 'w' : '';
    if (!unit) return t;
    const d = new Date(t * 1000);
    return t - (unit === 'mo' ? d.getUTCDate() - 1 : (d.getUTCDay() + 6) % 7) * 86_400;
  };
  const toCandle = (b: Bar, id: InstrumentId): CandlestickData<Time> => {
    const scale = 10 ** decimals;
    return { time: slotTime(b.start, id) as UTCTimestamp, open: b.open / scale, high: b.high / scale, low: b.low / scale, close: b.close / scale };
  };
  /** 大盤指數：成交量那一格畫成交金額（億，大盤指數第 3 段）；那一根沒有成交金額畫 0。 */
  const isIndex = (id: InstrumentId) => context.data.info(id)?.kind === 'index';
  const toVolume = (b: Bar, id: InstrumentId): HistogramData<Time> => ({
    time: slotTime(b.start, id) as UTCTimestamp, value: volumeValue(b, isIndex(id)), color: b.close >= b.open ? colors.volumeUp : colors.volumeDown,
  });
  /** 成交量那一格現在畫的是不是成交金額：商品清單比 K 線晚到時（剛配對），清單到了要整格重畫。 */
  let volumeAmount = false;
  const drawVolume = (id: InstrumentId) => {
    volumeAmount = isIndex(id);
    volume.setData(bars.map((b) => toVolume(b, id)));
    // 給測試讀的：成交量那一格畫的是成交金額還是量（圖畫在 canvas 上讀不到）
    holder.dataset.volume = volumeAmount ? 'amount' : 'volume';
  };
  /**
   * 對齊用的時間（第 5 段，sync.ts）：同步中、同一個週期的別張也在時，是大家的時間合起來（升冪，包含自己的）；
   * 這一串放在看不見的「時間軸」那一條（axis），K 線那一條只放自己的 K 棒：自己沒有交易的時間在圖上是空的一格，
   * 第 i 格在每一張都是同一個時間。不放成 K 線那一條的空格，是因為圖表算「最右邊一格」只看有資料的點，
   * 自己最後一根比別張早時兩張的右邊界會差一格（第 5 段實測）。沒有同步時是 undefined（只畫自己的）。
   * padFor 是這一串是哪一檔、哪個週期的（換檔、換週期之後舊的那一串不能用）。
   */
  let pad: readonly number[] | undefined;
  let padFor = '';
  /** 這一串時間對這張有用嗎（同一檔同一個週期，而且比自己的多：一樣多就是沒有空格，照不對齊畫）。 */
  const padNow = () => (pad && padFor === shown && pad.length > bars.length ? pad : undefined);
  /** 圖上的時間 → bars 的位置（空的一格不在裡面）。 */
  let timeIndex = new Map<number, number>();
  /** 圖上的時間 → 那一根真的時間（週 K、月 K 的格子在週一、1 號；沒有 K 棒的格子照圖上的）。 */
  function realTime(time: number): number {
    const idx = timeIndex.get(time);
    const id = current;
    return idx !== undefined && id && bars[idx] ? chartTime(bars[idx].start, id, intervalOfKey(shown.split('|')[1])) : time;
  }
  /** 回補時合成一次的重算對齊（onBar 的 grewLater）。 */
  let growFrame = 0;
  /** 圖上有幾格（含空的格子）。 */
  let slotCount = 0;
  const ownTimes = (id: InstrumentId) => bars.map((b) => slotTime(b.start, id));
  /** 交給 K 線那一條的資料（只有自己的 K 棒），順便重建時間 → 位置。 */
  const candleData = (id: InstrumentId): CandlestickData<Time>[] => {
    const own = bars.map((b) => toCandle(b, id));
    timeIndex = new Map(own.map((c, i) => [c.time as number, i]));
    return own;
  };
  /** 看不見的時間軸那一條：對齊用的時間（沒有時清空）。值都是 0，不參與價格區間。 */
  let axisDrawn: readonly number[] | undefined;
  const drawAxis = () => {
    const p = padNow();
    slotCount = p ? p.length : bars.length;
    const same = p === axisDrawn || (p && axisDrawn && p.length === axisDrawn.length && p.every((t, k) => t === axisDrawn![k]));
    if (same) return;
    axisDrawn = p;
    axis?.setData(p ? p.map((t): LineData<Time> => ({ time: t as UTCTimestamp, value: 0 })) : []);
    surface.logicalsChanged();
  };

  /** 換月落在哪幾根：換了資料、多了一根時重算。月 K 每一根都有一次，只寫字、不畫線。 */
  const markRolls = () => {
    const id = current;
    const key = [rolls, shown, bars.length, bars[0]?.start];
    if (key.every((v, i) => v === marksKey[i])) return;
    marksKey = key;
    const list = id && rolls ? rollMarks(bars, rolls, (modeFromKey(shown.split('|')[1]) ?? chosen).interval) : [];
    marks = new Map(list.map((m) => [m.start, m]));
    const monthly = shown.split('|')[1]?.startsWith('1mo');
    rollLines.set(id && !monthly ? list.map((m) => ({ time: slotTime(m.start, id) as UTCTimestamp, missing: m.spread === null })) : []);
    // 給測試讀的：圖上有換月的那幾根與調了多少（空的是沒調）
    if (list.length) holder.dataset.rolls = list.map((m) => `${m.start}:${m.spread ?? ''}`).join(' ');
    else delete holder.dataset.rolls;
  };

  const label = () => {
    markRolls();
    const id = current ?? '';
    const name = current ? context.data.quote(current)?.name ?? '' : '';
    holder.setAttribute('aria-label', `K 線圖：${id} ${name}，${chosen.label}${chosen.adjusted ? '（還原權息）' : ''}，${bars.length} 根`);
    holder.dataset.instrument = id;
    holder.dataset.interval = chosen.interval;
    // 畫好的週期（data-interval 是選了的，資料還在路上時兩個不一樣；查核 R6-S1）
    holder.dataset.shownMode = shown.split('|')[1] ?? '';
    holder.dataset.adjusted = String(chosen.adjusted);
    holder.dataset.bars = String(bars.length);
    // 圖上的格數（同步對齊時含空的格子，第 5 段的測試讀：同步中的幾張一樣多）
    holder.dataset.slots = String(slotCount);
    // 交給圖表的時間（讀回圖表自己的資料，5-6）：第一根與最後一根的 start（epoch 微秒）與圖上的時間（秒）。
    const data = candles.data();
    holder.dataset.firstStart = bars[0] ? String(bars[0].start) : '';
    holder.dataset.firstTime = data[0] ? String(data[0].time) : '';
    holder.dataset.lastStart = bars.at(-1) ? String(bars.at(-1)!.start) : '';
    holder.dataset.lastTime = data.at(-1) ? String(data.at(-1)!.time) : '';
  };
  /** 交給圖表的顏色（讀回圖表自己的設定，第一批 B1-2-2、B1-2-3 用）。 */
  const showColors = () => {
    const o = chart.options();
    const s = candles.options();
    const background = o.layout.background;
    // 成交量：一根漲的、一根跌的各是什麼顏色（不是顏色的集合：漲跌對調後集合一樣，測不出有沒有重設每一根；第二輪審查的小 4）
    const data = volume.data() as HistogramData<Time>[];
    const volumeOf = (rising: boolean) => {
      if (data.length !== bars.length) return '';
      const i = bars.findIndex((b) => (b.close >= b.open) === rising);
      return i < 0 ? '' : data[i]!.color ?? '';
    };
    holder.dataset.colors = JSON.stringify({
      background: background.type === ColorType.Solid ? background.color : '', text: o.layout.textColor, font: o.layout.fontFamily, fontSize: o.layout.fontSize,
      grid: [o.grid.vertLines.color, o.grid.horzLines.color], border: [o.rightPriceScale.borderColor, o.timeScale.borderColor],
      candles: [s.upColor, s.downColor, s.borderUpColor, s.borderDownColor, s.wickUpColor, s.wickDownColor],
      volume: [volumeOf(true), volumeOf(false)], ma: slots[0]!.options().color, lines: slots.map((x) => x.options().color),
    });
  };
  // 換主題、使用者自訂（第一批第 5 段）：外殼改 <html> 的 data-theme 與 style（樣式變數）；重讀變數、交給圖表，成交量的顏色跟著每一根，重設一次。
  // 讀出來和上次一樣就不動（設定頁改疏密、閃色這類和圖表無關的值也會觸發）；成交量的顏色有變才重設每一根（審查的小 4）。
  const themeWatcher = new MutationObserver(() => {
    const next = readChartStyle(root);
    if ((Object.keys(next) as (keyof ChartStyle)[]).every((k) => next[k] === colors[k])) return;
    const volumeChanged = next.volumeUp !== colors.volumeUp || next.volumeDown !== colors.volumeDown;
    colors = next;
    paint();
    renderLegend();
    if (!linesBox.hidden) renderLines();
    const id = current;
    if (volumeChanged && id && shown.startsWith(`${id}|`)) drawVolume(id);
    showColors();
  });
  themeWatcher.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] });
  showColors();

  /** 左上角：每條顯示中的線的名稱與數值（十字線指到的那一根，沒指時是最後一根），用線的顏色。 */
  function renderLegend() {
    const at = pointedGap !== undefined ? -1 : pointed !== undefined && pointed < bars.length ? pointed : bars.length - 1;
    legend.replaceChildren(...lineValues.map(({ n, label: name, values }) => {
      const item = document.createElement('span');
      item.className = 'kl-legend-item';
      item.style.color = lineColor(colors, n, lines[n]);
      const v = at >= 0 ? values[at] : Number.NaN;
      item.textContent = `${name} ${v !== undefined && Number.isFinite(v) ? v.toFixed(shownPlaces) : '—'}`;
      return item;
    }));
    if (info) renderInfo(at);
    if (press) renderPress();
  }
  const settledOf = (id: InstrumentId, bar: Bar) => futureReference(context.data.info(id)?.kind, chosen.interval, bar, context.data.quote(id));
  /** 換月的那一根：之前的價格調了多少。 */
  const rollOf = (bar: Bar) => { const mark = marks.get(bar.start); return mark && rollText(mark, decimals); };
  /** 手機長按那一塊：十字線指到一根時寫那一根，沒指時收起來。 */
  function renderPress() {
    const id = current;
    const at = pointed;
    const bar = at !== undefined ? bars[at] : undefined;
    if (!press || !held || !id || at === undefined || !bar) { press?.hide(); return; }
    press.show(pressInfo(bar, settledOf(id, bar) ?? referenceClose(bars, at, chosen.interval, warm.at(-1), outsideBar), decimals, chosen.interval, id, isIndex(id), context.data.info(id)?.kind), rollOf(bar));
    press.element.dataset.start = String(bar.start);
  }
  /** 電腦版左上角第一行（at 那一根）與成交量那一格的標籤。 */
  function renderInfo(at: number) {
    const id = current;
    const bar = at >= 0 ? bars[at] : undefined;
    const span = (cls: string, text: string) => { const e = document.createElement('span'); e.className = cls; e.textContent = text; return e; };
    if (id && pointedGap !== undefined) {
      // 空的一格：這一檔那個時間沒有交易（暫停交易的日子、那一分鐘沒成交）
      ohlc.replaceChildren(span('kl-info-label', '沒有交易'));
      ohlc.dataset.date = chartDate(pointedGap, chosen.interval);
      delete ohlc.dataset.start;
      ohlc.dataset.gap = String(pointedGap);
      ohlc.dataset.pointed = 'true';
      volLabel.textContent = isIndex(id) ? '成交金額 —' : '成交量 —';
      volLabel.style.top = `${chart.paneSize(0).height + 4}px`;
      return;
    }
    delete ohlc.dataset.gap;
    if (!id || !bar) { ohlc.replaceChildren(); volLabel.textContent = ''; delete ohlc.dataset.start; delete ohlc.dataset.date; return; }
    const amount = isIndex(id);
    // 分 K 的漲跌是和前一根比（股票也是），只有日 K 換成參考價
    const settled = chosen.interval === '1d' ? settledOf(id, bar) : undefined;
    const previous = settled === undefined ? (at > 0 ? bars[at - 1] : warm.at(-1)) : { close: settled };
    const x = infoText(bar, previous, decimals, chosen.interval, id, amount, context.data.info(id)?.kind);
    const parts: HTMLElement[] = [];
    for (const p of x.prices) parts.push(span('kl-info-label', p.label), span('kl-info-value', p.value));
    if (x.change) {
      const dir = x.change.dir === 'flat' ? '' : ` ${x.change.dir}`;
      const c = span(`kl-info-change${dir}`, x.change.diff);
      c.dataset.dir = x.change.dir;
      parts.push(c, span(`kl-info-pct${dir}`, x.change.pct));
    }
    parts.push(span('kl-info-label', amount ? '金額' : '量'), span('kl-info-value', x.volume), ...(amount && x.volume === '—' ? [] : [span('kl-info-label', amount ? '億' : volumeUnit(context.data.info(id)).name)]));
    const roll = rollOf(bar);
    if (roll) parts.push(span('kl-info-label', '換月'), span('kl-info-value kl-info-roll', roll));
    ohlc.replaceChildren(...parts);
    // 給測試讀的：寫的是哪一根（日期不寫在畫面上）、是不是十字線指到的（沒指時是最後一根）
    ohlc.dataset.start = String(bar.start);
    ohlc.dataset.date = x.date;
    ohlc.dataset.pointed = String(pointed !== undefined && pointed < bars.length);
    volLabel.textContent = amount ? `成交金額 ${x.volume}${x.volume === '—' ? '' : '億'}` : `成交量 ${x.volume}`;
    volLabel.style.top = `${chart.paneSize(0).height + 4}px`;
  }
  // 電腦版：圖的大小變了，成交量那一格的標籤跟著那一格的位置
  const infoResize = info && typeof ResizeObserver === 'function' ? new ResizeObserver(() => renderLegend()) : undefined;
  infoResize?.observe(holder);
  /** 十字線是別張叫的（crosshairAt）：這時圖表回報的位置不算，資訊列照別張給的時間。 */
  let syncedCrosshair = false;
  /** 十字線指到哪一根（idx）或哪一個空格（gap）。 */
  const setPointed = (idx: number | undefined, gap: number | undefined) => {
    if (idx === pointed && gap === pointedGap) return;
    pointed = idx;
    pointedGap = gap;
    renderLegend();
  };
  chart.subscribeCrosshairMove((param: MouseEventParams<Time>) => {
    // 圖上的時間換成 bars 的位置（同步對齊時圖上有空的格子，第幾格不等於第幾根）
    const t = typeof param.time === 'number' && param.logical !== undefined ? param.time : undefined;
    const idx = t === undefined ? undefined : timeIndex.get(t);
    // 使用者的游標：同步中別張的十字線停在同一個時間。游標移出畫面（例如移到價格軸上）時圖表回報的事件沒有 sourceEvent，
    // 所以用「十字線現在是不是別張放的」分：不是別張放的都是這張自己的，照樣傳給別張（別張一起收掉，左上角一起回到最後一根）
    if (param.sourceEvent) syncedCrosshair = false;
    if (syncedCrosshair) return; // 別張叫的：資訊列照 crosshairAt 給的時間寫（圖表遇到最後面的空格會把十字線吸到最後一根，回報的是那一根）
    if (member) syncGroup.crosshairMoved(member, t);
    setPointed(idx, t !== undefined && idx === undefined ? t : undefined);
  });

  let drawToken = 0;
  /**
   * 盤中跳動時只有最後幾根變了：只把那幾根的點交給圖表（update），不整條重設（setData 六條線在降速 4 倍時多掉約兩成的格；
   * docs/tasks/ma-lines.md 第 6 節）。指標是照時間往前算的（第 i 根只用到第 i 根以前），前面的點不會變。
   * tailFrom 是這次變了的第一根（bars 的位置）；undefined 是整條重畫（換線、換資料、換主題）。
   */
  let tailFrom: number | undefined;
  let fullPending = true;
  /** 照這個週期的線重算、重畫（暖機的 K 棒接在前面一起算，只畫範圍裡的）。 */
  const drawLines = async () => {
    linesFrame = 0;
    const tail = fullPending ? undefined : tailFrom;
    fullPending = false;
    tailFrom = undefined;
    const my = ++drawToken;
    const id = current;
    const want = lines;
    if (tail === undefined) paintSeries();
    const clear = () => {
      for (const x of slots) x.setData([]);
      for (const x of extra) x.series.setData([]);
      lineValues = [];
      renderLegend();
      holder.dataset.lines = '[]';
    };
    if (!id || bars.length === 0) { clear(); return; }
    const fns = await Promise.all(want.map((line) => (line.hidden ? undefined : context.data.indicator(line.indicator).catch(() => undefined))));
    if (my !== drawToken || id !== current) {
      // 整條重畫被後來的蓋掉（後來的可能只畫尾巴）：下一個畫面再整條畫一次
      if (tail === undefined) scheduleLines();
      return;
    }
    // 只畫尾巴、但 K 棒的整段重畫還沒做（剛插進一根回補的）：圖表裡還沒有那幾根，update 會丟錯；重畫完會整條畫一次
    if (tail !== undefined && redrawFrame) return;
    const all = warm.length ? [...warm, ...bars] : bars;
    const skip = all.length - bars.length;
    const n = all.length;
    const input = { start: new Float64Array(n), open: new Float64Array(n), high: new Float64Array(n), low: new Float64Array(n), close: new Float64Array(n), volume: new Float64Array(n) };
    const scale = 10 ** decimals;
    all.forEach((b, i) => { input.start[i] = b.start; input.open[i] = b.open / scale; input.high[i] = b.high / scale; input.low[i] = b.low / scale; input.close[i] = b.close / scale; input.volume[i] = b.volume; });
    const values: typeof lineValues = [];
    const toData = (out: Float64Array) => {
      const data: LineData<Time>[] = [];
      bars.forEach((b, i) => { const v = out[skip + i]!; if (!Number.isNaN(v)) data.push({ time: slotTime(b.start, id) as UTCTimestamp, value: v }); });
      return data;
    };
    /** 交給圖表：整條，或只有 tail 以後的那幾個點。 */
    const put = (target: ISeriesApi<'Line'>, out: Float64Array) => {
      if (tail === undefined) { target.setData(toData(out)); return; }
      for (let i = tail; i < bars.length; i++) {
        const v = out[skip + i]!;
        if (!Number.isNaN(v)) target.update({ time: slotTime(bars[i]!.start, id) as UTCTimestamp, value: v }, i < bars.length - 1);
      }
    };
    let extraUsed = 0;
    want.forEach((line, k) => {
      const fn = fns[k];
      const info = infos.find((x) => x.id === line.indicator);
      const slot = slots[k]!;
      if (!fn || !info) { if (tail === undefined) slot.setData([]); return; }
      const out = fn(input, line.params);
      info.outputs.forEach((o, j) => {
        const series = out[o.id];
        if (j === 0) {
          if (series) put(slot, series);
          else slot.setData([]);
          if (series) values.push({ n: k, label: lineLabel(line, infos), values: series.subarray(skip) });
          return;
        }
        if (!series) return;
        let e = extra[extraUsed];
        if (!e) { e = { series: chart.addSeries(LineSeries, lineOptions), line: k }; extra.push(e); }
        e.line = k;
        e.series.applyOptions(seriesStyle(k));
        put(e.series, series);
        extraUsed++;
      });
    });
    // 沒用到的只在整條重畫時清（只畫尾巴時它們本來就是空的；每清一條圖表都要整個重算一次）
    if (tail === undefined) {
      for (let k = want.length; k < slots.length; k++) slots[k]!.setData([]);
      for (let k = extraUsed; k < extra.length; k++) extra[k]!.series.setData([]);
    }
    lineValues = values;
    renderLegend();
    // 給測試讀的（MA-4、MA-7）：每條線在圖表裡的第一個值與最後一個值（從圖表讀回來，只畫尾巴畫錯了也看得出來；JSON 的數字和 Float64 逐位元一樣）。
    holder.dataset.lines = JSON.stringify(values.map((x) => {
      const drawn = slots[x.n]!.data() as readonly LineData<Time>[];
      return {
        label: x.label,
        width: slots[x.n]!.options().lineWidth,
        color: slots[x.n]!.options().color,
        firstIndex: x.values.findIndex((v) => !Number.isNaN(v)),
        first: drawn[0]?.value ?? null,
        last: drawn.at(-1)?.value ?? null,
        lastTime: drawn.at(-1)?.time ?? null,
        points: drawn.length,
        // 算出來的（和上面從圖表讀回來的比，看只畫尾巴有沒有畫對）
        expectLast: x.values.at(-1) ?? null,
        expectPoints: x.values.reduce((n, v) => (Number.isNaN(v) ? n : n + 1), 0),
      };
    }));
  };
  const drawAll = () => { fullPending = true; return drawLines(); };
  /** 盤中跳動時線最多隔這麼久更新一次（💡 毫秒）：多條線每個畫面都更新，降速 4 倍時掉格明顯變多；線本來就動得慢，看不出差別。 */
  const TAIL_EVERY_MS = 250;
  let lastTail = 0;
  let tailTimer: ReturnType<typeof setTimeout> | undefined;
  /** from：只有這一根以後變了（盤中跳動）；不給是整條重畫（下一個畫面就畫）。 */
  const scheduleLines = (from?: number) => {
    if (from === undefined) fullPending = true;
    else tailFrom = Math.min(tailFrom ?? from, from);
    if (linesFrame) return;
    const wait = fullPending ? 0 : lastTail + TAIL_EVERY_MS - performance.now();
    if (wait <= 0) {
      clearTimeout(tailTimer);
      tailTimer = undefined;
      linesFrame = requestAnimationFrame(() => { if (!fullPending) lastTail = performance.now(); void drawLines(); });
    } else if (!tailTimer) {
      tailTimer = setTimeout(() => { tailTimer = undefined; scheduleLines(tailFrom); }, wait);
    }
  };
  let redrawFrame = 0;
  const redraw = () => {
    redrawFrame = 0;
    const id = current;
    if (!id) return;
    quietly(() => {
      candles.setData(candleData(id));
      drawAxis();
      drawVolume(id);
    });
    toSurface({ kind: 'all' });
    status.textContent = '';
    label();
    // 排著重畫時 setPad 沒重寫看到的日期（查核 R4-S4）
    markEdges();
    scheduleLines();
    tags.update();
  };
  const scheduleRedraw = () => { if (!redrawFrame) redrawFrame = requestAnimationFrame(redraw); };
  const cancelRedraw = () => { cancelAnimationFrame(redrawFrame); redrawFrame = 0; };


  const onBar = (b: Bar) => {
    const id = current;
    // 載入時是 0 根的圖（新上市、伺服器第一天用）也要接：第一根到了就畫（審查 R1-S1）
    if (!id || shown !== `${id}|${modeKey(chosen)}`) return;
    if (isMinuteMode(chosen) !== (b.interval === '1m')) return;
    const updated = context.data.barFor(id, chosen.interval, chosen.adjusted, b.start);
    if (!updated) return;
    // 在已經畫的序列裡找同一個 start 的那一根（晚到的成交改到的可能不是最後一根）。
    let i = bars.length - 1;
    while (i >= 0 && bars[i]!.start > updated.start) i--;
    const existing = i >= 0 && bars[i]!.start === updated.start;
    const historical = existing && i < bars.length - 1;
    const t = slotTime(updated.start, id);
    /** 多了一根：同步中別張重算對齊（第 5 段）。插進去的（回補一次推來幾百根）合成下一個畫面算一次（查核 R1-S6）。 */
    const grew = () => { if (member) syncGroup.dataChanged(member); };
    const grewLater = () => { if (member && !growFrame) growFrame = requestAnimationFrame(() => { growFrame = 0; if (member) syncGroup.dataChanged(member); }); };
    if (existing) bars[i] = updated;
    else if (i === bars.length - 1) { bars.push(updated); timeIndex.set(t, bars.length - 1); }
    else {
      // 比後面的晚到、圖上還沒有的一根（伺服器盤中向來源回補今天前面的 1 分 K 時一根一根推來，也可能比圖上第一根還早）：
      // 圖表的 update 只能改最後一根或已經有的，插不進去，所以插進 bars、下一個畫面整段重畫一次（回補一次推來幾百根，
      // 合成一次重畫；第四輪審查 R4-S1、R4-S2）。不捲動，使用者看的位置留著。
      bars.splice(i + 1, 0, updated);
      scheduleRedraw();
      grewLater();
      return;
    }
    // 整段重畫還沒做：圖表裡還沒有插進去的那幾根，改 bars 就好
    if (redrawFrame) { scheduleRedraw(); if (!existing) grewLater(); return; }
    const draw = () => {
      candles.update(toCandle(updated, id), historical);
      volume.update(toVolume(updated, id), historical);
    };
    if (existing) draw(); else quietly(draw);
    toSurface({ kind: 'tail', from: i >= 0 && bars[i]!.start === updated.start ? i : bars.length - 1 });
    if (!existing) grew();
    tags.update();
    status.textContent = '';
    label();
    scheduleLines(i >= 0 && bars[i]!.start === updated.start ? i : bars.length - 1);
  };

  /** 價格軸的字照這一檔的小數位數寫（接著今日走勢時由 today.ts 給）。 */
  function applyPriceFormat() {
    shownPlaces = current ? shownDecimals(current, decimals, bars.length ? bars.at(-1)!.close / 10 ** decimals : undefined) : decimals;
    candles.applyOptions({ priceFormat: today?.priceFormat(shownPlaces) ?? { type: 'price', precision: shownPlaces, minMove: 1 / 10 ** shownPlaces } });
  }
  /** keepView：資料重拿（連上之後、換日、新的除權息）時不捲回最新，使用者拉回去看的位置留著（第二輪審查 R2-N1）。 */
  async function load(painted?: Promise<void>, keepView = false): Promise<void> {
    const id = current;
    if (!id) return;
    const my = ++token;
    status.textContent = '';
    // 換檔、換週期（或重拿）：長按那一塊先收起來，不要在新資料到之前還寫舊的那一根（審查 6）
    if (press?.shown) { held = false; chart.clearCrosshairPosition(); press.hide(); }
    const want = chosen;
    // 日、週、月多要範圍以前的幾根給線暖機（分 K 不給，docs/tasks/ma-lines.md 3.5）
    // 至少多一根：圖上最早那一根的漲跌要和它的前一根比
    const need = isMinuteMode(want) ? 0 : Math.max(1, warmupFor(lines, infos));
    // 開始拿就記下（拿的途中加了更長的線，看得出這次拿的不夠、要再拿一次）
    warmRequested = need;
    let result;
    for (let attempt = 0; ; attempt++) {
      try {
        result = await context.data.series(id, want.interval, want.adjusted, need);
        break;
      } catch (error) {
        void error;
        if (my !== token) return;
        // 圖上不留前一檔（或前一個週期）的 K 線：報價是新的、圖是舊的容易看錯。重新連上時會再拿一次（onStale；審查 R1-S2）。
        cancelRedraw();
        bars = [];
        rolls = undefined;
        shown = '';
        timeIndex = new Map();
        dailyNote.textContent = '';
        candles.setData([]);
        drawAxis();
        volume.setData([]);
        toSurface({ kind: 'all' });
        warm = [];
        void drawAll();
        label();
        today?.fitsChanged();
        // 剛好失敗的那一次（iPhone 從主畫面剛打開、私人網路還在接上時，第一個請求可能送不到）先自己再試，都不行才寫拿不到：
        // WebSocket 沒斷時沒有「連上之後」的重拿（onStale），不再試就要使用者自己再點一次。
        const wait = LOAD_RETRY_MS[attempt];
        if (wait === undefined) {
          status.textContent = '拿不到 K 線（連不上伺服器？）';
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, wait));
        if (my !== token) return;
      }
    }
    if (painted) await painted;
    if (my !== token) return; // 已經換成別的了（被蓋掉）
    decimals = context.data.info(id)?.priceDecimals ?? 2;
    cancelRedraw();
    bars = result.bars;
    rolls = result.rolls;
    warm = result.warmup ?? [];
    dailyNote.textContent = result.history?.note ? DAILY_NOTES[result.history.note] : '';
    pointed = undefined;
    applyPriceFormat();
    // 圖上原本是同一檔同一週期才留著使用者看的位置；換檔、換週期那一次沒畫出來（拿不到、被蓋掉），由重拿畫上的也捲到最新（第三輪審查 R3-S3）
    const sameView = shown === `${id}|${modeKey(want)}`;
    const sameMode = shown.split('|')[1] === modeKey(want);
    shown = `${id}|${modeKey(want)}`;
    // 換週期是按週期列（或別張換了跟著換），接下來的捲動不是在拖圖：剛拖過圖的那一秒也不算使用者拖的
    if (!sameMode) userUntil = 0;
    pointedGap = undefined;
    quietly(() => {
      candles.setData(candleData(id));
      drawAxis();
      drawVolume(id);
    });
    toSurface({ kind: 'all' });
    chart.timeScale().applyOptions({ timeVisible: want.interval.endsWith('m') && want.interval !== '1mo', secondsVisible: false });
    label();
    context.perf.chartSet(id, want.interval, want.adjusted, result.origin);
    if (!bars.length) status.textContent = '還沒有這個週期的 K 線';
    // 新的週期畫上去的同時，今日走勢接上來或放回去（在捲到最新之前：捲的是換好的寬度）
    today?.fitsChanged();
    // 同步中（第 5 段）：重算對齊的時間、看的範圍跟著同一個週期的別張（就不捲到最新）
    // 換了週期時一律捲到最新：以誰為準的那一張的範圍是舊週期的格子，套過來會停在不相干的一段（例如整片空白的最左邊）；
    // 每一張換好都捲到最新，最後一起停在最新（捲動中別張跟著以誰為準的那一張）。只換股票時照以誰為準的那一張看同一段日期
    if (member && sameMode && !sameView) syncGroup.instrumentChanged(member);
    // 換週期時以誰為準的那一張也換好了：照它（它正在捲到最新就一起捲；查核 R6-M2：新加的那一張第一次拿到資料時不再自己另外捲）
    const followed = member ? syncGroup.dataChanged(member) : false;
    if (!followed && (!keepView || !sameView)) goLatest();
    // 換檔、換週期時價格區間回到自動貼合（價格軸不能拖，正常不會關掉；保險起見，免得新的那一檔整片在區間外）
    if (!sameView) chart.priceScale('right').applyOptions({ autoScale: true });
    tags.update();
    void drawAll();
    // 同步中：畫好之後量價格軸，每張放到一樣寬（上下並排時 K 棒才對齊）
    if (member) requestAnimationFrame(() => { if (member) syncGroup.axes(); });
    showColors(); // 給測試讀的，放在量測（chartSet）之後
  }

  // 連上之後（分 K）、換日之後（全部），手上的 K 線可能少了一段：重新拿（資料中心已經丟掉不完整的那份；審查 R1-M2）。
  // 拿不到的那一次（R1-S2）也在連上之後重試：圖是空的，任何週期都重拿。
  const offStale = context.data.onStale((scope, touches) => {
    if (!current || !touches(current)) return;
    if (scope === 'all' || isMinuteMode(chosen) || shown === '') void load(undefined, true);
  });

  // 電腦版：同一頁的別張 K 線（第 5 段）。股名點了換股（固定看那一檔），連結圖示打開、關掉同步。
  // 只有一張、自選股收著時（第 7 段）：股名旁邊 ‹ ›，點股名是換檔，不固定。
  const stepper = head && context.switcher ? createStepper(context, head.title, () => current) : undefined;
  const fixedNow = () => context.fixed?.current() !== undefined;
  const stepping = () => context.switcher?.active() === true && !fixedNow();
  const picker = head && context.fixed ? createStockPicker(context, head.name, () => (stepping() && syncGroup.count() < 2 ? current : undefined), (id, e) => {
    const input = { timeStamp: e.timeStamp, kind: 'pointer', repeat: false } as const;
    if (id && stepping() && syncGroup.count() < 2) context.select(id, input);
    else context.fixed?.set(id, input);
    refreshHead();
  }) : undefined;
  const offSwitcher = context.switcher?.onChange(() => refreshHead());
  if (head && picker) {
    head.element.append(picker.element);
    head.name.addEventListener('click', () => { if (picker.isOpen()) picker.close(); else { closeMore(); closeDots(); closeLines(); picker.open(); } });
  }
  function refreshHead() {
    if (!head) return;
    const many = syncGroup.count() >= 2;
    const fixed = fixedNow();
    const pickable = many || fixed || stepping();
    head.setTools({ pickable: !!picker && pickable, fixed, link: many ? syncGroup.on() : undefined });
    if (!pickable) picker?.close();
    stepper?.update(stepping());
  }
  head?.link.addEventListener('click', () => { if (member) syncGroup.setOn(!syncGroup.on(), member); });
  /** 右邊價格軸至少多寬（同步中和別張一樣寬；sync.ts 的 axes）。 */
  let axisMin = 0;
  if (!phone) {
    member = {
      shownMode: () => shown.split('|')[1] ?? '',
      toLatest: () => latestIntent,
      scrollToLatest: goLatest,
      chosenMode: () => modeKey(chosen),
      times: () => (current && shown.startsWith(`${current}|`) ? ownTimes(current) : []),
      setPad(next) {
        pad = next;
        padFor = shown;
        const id = current;
        // 整段重畫排著的話，重畫時就用新的那一串
        if (!id || !shown.startsWith(`${id}|`) || redrawFrame) return;
        drawAxis();
        label();
        // 格子換了一串、看的格子沒變時圖表不回報範圍：看到的日期在這裡重寫（查核 R3-S2）
        markEdges();
      },
      range: () => {
        // 別張叫這張看的範圍還沒套上（下一個畫面才套）：回那個要求。不然同一個畫面裡再比一次時以為已經一樣、略過，
        // 舊的要求之後套上去蓋掉新的（查核 R3-M2：拉回去看時關掉「停在最新一根」）
        if (showing) return { ...showing };
        const r: LogicalRange | null = chart.timeScale().getVisibleLogicalRange();
        return r ? { from: r.from, to: r.to } : null;
      },
      showRange: (r) => {
        showing = r;
        latestIntent = false;
        chart.timeScale().setVisibleLogicalRange(r);
        cancelAnimationFrame(showingFrame);
        showingFrame = requestAnimationFrame(() => { showingFrame = requestAnimationFrame(() => { showingFrame = 0; showing = undefined; }); });
      },
      follow: (key) => {
        const m = modeFromKey(key);
        if (m) choose(m, { timeStamp: performance.now(), kind: 'auto', repeat: false }, true);
      },
      crosshairAt(time) {
        // 收掉也記成別張放的：收掉時圖表回報的事件不會再傳回去（不然兩張互傳）
        if (time === undefined) { syncedCrosshair = true; chart.clearCrosshairPosition(); today?.crosshairAt(undefined); setPointed(undefined, undefined); return; }
        const idx = timeIndex.get(time);
        // 價格放在那一根的收盤；空的一格放前一根的（十字線的橫線要在圖上）
        let b = idx === undefined ? undefined : bars[idx];
        if (!b && current) { const id = current; for (let k = bars.length - 1; k >= 0 && !b; k--) if (slotTime(bars[k]!.start, id) <= time) b = bars[k]; }
        b ??= bars[0];
        if (!b) return;
        syncedCrosshair = true;
        chart.setCrosshairPosition(b.close / 10 ** decimals, time as UTCTimestamp, candles);
        today?.crosshairAt(b.close / 10 ** decimals);
        setPointed(idx, idx === undefined ? time : undefined);
      },
      axisWidth: () => chart.priceScale('right').width(),
      setAxisWidth(width) {
        if (width === axisMin) return;
        axisMin = width;
        chart.priceScale('right').applyOptions({ minimumWidth: width });
      },
      refresh: refreshHead,
    };
    syncGroup.join(member);
  }
  refreshHead();
  // 別的模組的圖層（說明書的 provides.layers）：主程式照說明書載入，交給它這張圖的圖面
  const layerHost: LayerHost | undefined = context.layers?.(surface.surface);
  /** 今天那一塊照哪個週期：圖上畫著的；還沒畫過、拿不到時是選的那一個。 */
  const dockMode = () => shown.split('|')[1] || modeKey(chosen);
  // 今天那一塊：圖都建好了才交給版面（版面可能當場就把今日走勢接上來）
  if (body) {
    today = createToday({
      body, chart, candles, current: () => current, formatChanged: applyPriceFormat,
      shown: () => (current && shown.startsWith(`${current}|`) ? { instrument: current, day: bars.at(-1)?.tradingDay } : undefined),
      changed: (view) => surface.todayChanged(view),
      fits: () => docked.includes(dockMode()),
      allow: () => setDocked(dockMode(), true),
      opened: () => { tags.update(); goLatest(); },
    });
  }
  const withdrawToday = today && context.today?.offer(today.slot);

  return {
    setInstrument(id) {
      if (id === current) return;
      current = id;
      head?.setInstrument(id);
      stepper?.update(stepping());
      today?.instrumentChanged(id);
      offBar();
      offAction();
      offBar = context.data.onBar(id, onBar);
      unwatchQuote();
      unwatchQuote = context.data.watch([id], () => {
        // 商品清單晚到、小數位數和畫的時候不一樣（台指期沒有小數）：整張照新的位數重畫
        const known = context.data.info(id)?.priceDecimals;
        if (current === id && shown.startsWith(`${id}|`) && known !== undefined && known !== decimals) {
          decimals = known;
          applyPriceFormat();
          cancelRedraw();
          if (bars.length) redraw();
        }
        tags.update();
        // 商品清單晚到、這一檔原來是指數：成交量那一格改畫成交金額、標籤跟著換
        if (current === id && shown.startsWith(`${id}|`) && isIndex(id) !== volumeAmount) { drawVolume(id); renderLegend(); }
      });
      offAction = context.data.onAction(id, () => { if (chosen.adjusted) void load(undefined, true); });
      // 換了一檔：資料先開始拿，畫圖等價格那個畫面畫出來（主要資訊先出）。只換週期時不用等。
      void load(afterPaint());
    },
    dispose() {
      withdrawToday?.();
      layerHost?.dispose();
      surface.dispose();
      rollLines.dispose();
      today?.dispose();
      if (member) syncGroup.leave(member);
      member = undefined;
      picker?.dispose();
      offSwitcher?.();
      stepper?.dispose();
      syncResize?.disconnect();
      cancelAnimationFrame(resizeFrame);
      window.removeEventListener('pointerup', onRelease);
      window.removeEventListener('pointercancel', onRelease);
      tags.dispose();
      head?.dispose();
      infoResize?.disconnect();
      stopHold();
      unwatchQuote();
      themeWatcher.disconnect();
      offLines();
      lockListeners.delete(onLock);
      dockListeners.delete(onDocked);
      document.removeEventListener('pointerdown', onOutside);
      offBar();
      offAction();
      offStale();
      cancelAnimationFrame(linesFrame);
      clearTimeout(tailTimer);
      drawToken++;
      cancelRedraw();
      cancelAnimationFrame(growFrame);
      cancelAnimationFrame(showingFrame);
      clearTimeout(latestTimer);
      token++;
      chart.remove();
      root.replaceChildren();
    },
  };
};

export const panels = { kline: createKline };
