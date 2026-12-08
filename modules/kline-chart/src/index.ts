// K 線圖面板（docs/tasks/skeleton.md 5b、docs/tasks/first-release-batch1.md 第 1 段）：Lightweight Charts v5。
// - 週期：分 K 有 1、2、3、5、10、15、30、60 分與自訂（1～240 分）；日、週、月各有原始與還原權息。分 K 沒有還原。
// - 工具列只露出釘選的幾個週期（預設 2 分、5 分與還原日），其他的收在「更多」；在「更多」裡點 ☆ 釘選或拿掉，
//   存在裝置上。不用長按：長按在 iPhone 上會變成選字，也不容易發現（實作者自己選的做法）。正在看的週期沒有釘選時，也暫時露出來。
// - 鍵盤：焦點在這個面板裡（不在輸入框）時，1、2、3、5、0（60 分）切分 K，D、W、M 切日、週、月，A 在原始與還原之間切。
// - 每個面板各記各的週期（PanelContext.key）；新的面板用這台裝置最後選的。
// - 切換個股與週期都只換資料、不重建圖表（藍圖第 6 節第 5 點；5-4、5-21 檢查 canvas 還是同一個畫面元素）。
// - 可以疊均線（運算模組 istock.indicator-ma，💡 預設 20 根），用圖上畫的那一條序列算：還原的圖疊的是還原價的均線。
// - 建圖時把 layout.attributionLogo 設成 false：預設是開的，點了會把網頁的網址送給 TradingView（〈平台事實〉）；
//   作者與連結放在關於頁（D-004 第 4 點）。圖的外框帶無障礙標籤：商品、週期、是不是還原與根數。
// - 一根收完之後晚到的成交改的是同一個 start 的那一根（historicalUpdate），不是最後一根（5-6）。
// 這個檔在 Node 也要載得了（說明書的檢查）：Lightweight Charts 在建圖時才用到 DOM。
import { CandlestickSeries, ColorType, createChart, CrosshairMode, HistogramSeries, LineSeries } from 'lightweight-charts';
import type { CandlestickData, HistogramData, IChartApi, ISeriesApi, LineData, Time, UTCTimestamp } from 'lightweight-charts';
import { afterPaint, chartTime, MAX_MINUTE_INTERVAL, minutesOf } from '@istock/sdk';
import type { Bar, ChartInterval, InstrumentId, MinuteInterval, Panel, PanelContext, PanelFactory, SwitchInput } from '@istock/sdk';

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
/** 💡 預設釘選在工具列上的週期。 */
export const DEFAULT_PINNED: readonly string[] = ['2m', '5m', '1d+adj'];
/** 拿 K 線失敗時再試前等的時間（毫秒）；試完還不行才寫「拿不到 K 線」。 */
const LOAD_RETRY_MS = [500, 2000];
export const DEFAULT_MA = 20;
/** 這台裝置的設定（最後選的週期、均線、釘選）；新的面板用這裡的週期。 */
const KEY = 'istock.kline';
/** 每個面板各自的週期（PanelContext.key → 週期），💡 最多留 20 個（最久沒用的先丟）。 */
const PANEL_STORE = 'istock.kline.panels';
const PANELS_MAX = 20;

/** 圖表的顏色與字：Lightweight Charts 不吃 CSS 變數，從樣式變數（apps/web/src/styles/tokens.css 的 --chart-*）讀出來交給它（第一批第 2 段）。 */
export interface ChartStyle {
  background: string; text: string; grid: string; border: string;
  up: string; down: string; volumeUp: string; volumeDown: string; ma: string;
  font: string; fontSize: string;
}
const STYLE_VARS: Record<keyof ChartStyle, string> = {
  background: '--chart-bg', text: '--chart-text', grid: '--chart-grid', border: '--chart-border',
  up: '--chart-up', down: '--chart-down', volumeUp: '--chart-volume-up', volumeDown: '--chart-volume-down', ma: '--chart-ma',
  font: '--chart-font', fontSize: '--chart-font-size',
};
export function readChartStyle(element: Element): ChartStyle {
  const style = getComputedStyle(element);
  const out = {} as ChartStyle;
  for (const [key, name] of Object.entries(STYLE_VARS) as [keyof ChartStyle, string][]) out[key] = style.getPropertyValue(name).trim();
  return out;
}
/** 字級的變數（例如 12px）換成圖表要的數字；讀不懂的用圖表的預設 12。 */
const pixels = (value: string) => { const n = Number.parseFloat(value); return Number.isFinite(n) && n > 0 ? n : 12; };

export const modeKey = (m: Pick<ChartMode, 'interval' | 'adjusted'>) => `${m.interval}${m.adjusted ? '+adj' : ''}`;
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

interface DeviceSettings { chosen?: string; ma?: boolean; period?: number; pinned?: string[]; lockRight?: boolean }
/** 「拖到最新一根就停住」是整台裝置一份：一個面板改了，開著的其他 K 線面板一起換。 */
const lockListeners = new Set<(on: boolean) => void>();
/** 停住時右邊不留空位；不停住時照原本留 4 根的空位，可以一直往右拖。 */
const timeScaleLock = (on: boolean) => ({ fixRightEdge: on, rightOffset: on ? 0 : 4 });
type PanelSettings = Record<string, { chosen: string; used: number }>;
/** 讀裝置上存的設定：不是物件（壞掉、被別的版本寫成別的東西）就用預設的。 */
const readJson = <T extends object>(key: string, fallback: T): T => {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? v as T : fallback;
  } catch { return fallback; }
};
const writeJson = (key: string, value: unknown) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 存不了也照常 */ } };

const createKline: PanelFactory<HTMLElement> = (context: PanelContext<HTMLElement>): Panel => {
  const root = context.element;
  root.classList.add('kl');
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
  root.append(bar, holder, status);

  const device = readJson<DeviceSettings>(KEY, {});
  const panels = readJson<PanelSettings>(PANEL_STORE, {});
  const panelChosen = panels[context.key]?.chosen;
  let chosen: ChartMode = modeFromKey(typeof panelChosen === 'string' ? panelChosen : undefined) ?? modeFromKey(typeof device.chosen === 'string' ? device.chosen : undefined) ?? MODES.find((m) => modeKey(m) === '1d')!;
  let maOn = device.ma ?? true;
  let period = device.period && device.period >= 1 && device.period <= 400 ? device.period : DEFAULT_MA;
  const readPinned = (d: DeviceSettings) => (Array.isArray(d.pinned) ? d.pinned.filter((k) => typeof k === 'string' && modeFromKey(k)) : [...DEFAULT_PINNED]);
  let pinned: string[] = readPinned(device);
  let lockRight = device.lockRight !== false;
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

  const choose = (m: ChartMode, input: SwitchInput) => {
    if (modeKey(m) === modeKey(chosen)) return;
    chosen = m;
    save({ chosen: modeKey(chosen) });
    renderBar();
    if (current) context.perf.begin(current, input);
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
    if (!more.hidden) { customError.textContent = ''; customInput.removeAttribute('aria-invalid'); renderMore(); }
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

  const maLabel = document.createElement('label');
  maLabel.className = 'kl-ma';
  const maBox = document.createElement('input');
  maBox.type = 'checkbox';
  maBox.checked = maOn;
  const maPeriod = document.createElement('input');
  maPeriod.type = 'number';
  maPeriod.min = '1';
  maPeriod.max = '400';
  maPeriod.value = String(period);
  maPeriod.setAttribute('aria-label', '均線的根數');
  maLabel.append(maBox, ' 均線 ', maPeriod);

  /** 工具列：釘選的週期（照 MODES 的順序），正在看的沒釘選就接在後面，再來是「更多」與均線。 */
  // 重建按鈕時焦點不能掉到 <body>：快捷鍵掛在這個面板上，焦點掉了就收不到（點一下「日」再按 2 要有用）。
  const renderBar = () => {
    const active = document.activeElement;
    const was = active instanceof HTMLElement && bar.contains(active) ? active : null;
    const shownModes = MODES.filter((m) => pinned.includes(modeKey(m)));
    if (!shownModes.some((m) => modeKey(m) === modeKey(chosen))) shownModes.push(chosen);
    bar.replaceChildren(...shownModes.map((m) => modeButton(m, 'mode')), moreButton, more, maLabel);
    if (!more.hidden) renderMore();
    if (!was || document.activeElement === was) return;
    const sameAs = (attr: string, value: string | undefined) => (value === undefined ? null : bar.querySelector<HTMLElement>(`[${attr}="${value}"]`));
    const target = sameAs('data-mode', was.dataset.mode ?? was.dataset.moreMode) ?? sameAs('data-pin', was.dataset.pin) ?? was;
    target.focus({ preventScroll: true });
    if (document.activeElement !== target) holder.focus({ preventScroll: true });
  };
  renderBar();

  // 點「更多」以外的地方就收起來。
  const onOutside = (e: PointerEvent) => { if (!more.hidden && !more.contains(e.target as Node) && !moreButton.contains(e.target as Node)) closeMore(); };
  document.addEventListener('pointerdown', onOutside);

  // 快捷鍵：焦點在這個面板裡、不在輸入框，也沒按 Ctrl、⌘、Alt。
  root.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || e.isComposing) return;
    if (e.key === 'Escape' && !more.hidden) { closeMore(); moreButton.focus(); return; }
    const target = e.target as HTMLElement | null;
    // 打字用的才算輸入框：勾了「均線」之後焦點在勾選框上，快捷鍵照樣要有用
    if (target && (target.closest('input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]), textarea, select, [contenteditable="true"]'))) return;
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
    timeScale: timeScaleLock(lockRight),
    crosshair: { mode: CrosshairMode.Normal },
  });
  const candles: ISeriesApi<'Candlestick'> = chart.addSeries(CandlestickSeries, {});
  const volume: ISeriesApi<'Histogram'> = chart.addSeries(HistogramSeries, { priceScaleId: 'vol', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false });
  chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
  const ma: ISeriesApi<'Line'> = chart.addSeries(LineSeries, { lineWidth: 1, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false });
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
  // 最右邊看到哪裡（邏輯位置，最後一根是 bars.length - 1）：測試讀它確認拖不過最新一根
  chart.timeScale().subscribeVisibleLogicalRangeChange((range) => { holder.dataset.rightEdge = range ? range.to.toFixed(2) : ''; });
  /** 把顏色與字交給圖表（建好時與換主題時；換主題不重建圖表，canvas 還是同一個）。 */
  const paint = () => {
    const c = colors;
    chart.applyOptions({
      layout: { background: { type: ColorType.Solid, color: c.background }, textColor: c.text, fontFamily: c.font, fontSize: pixels(c.fontSize) },
      grid: { vertLines: { color: c.grid }, horzLines: { color: c.grid } },
      rightPriceScale: { borderColor: c.border },
      timeScale: { borderColor: c.border },
    });
    candles.applyOptions({ upColor: c.up, downColor: c.down, borderUpColor: c.up, borderDownColor: c.down, wickUpColor: c.up, wickDownColor: c.down });
    ma.applyOptions({ color: c.ma });
  };
  paint();

  let current: InstrumentId | undefined;
  let token = 0;
  let bars: Bar[] = [];
  /** 圖上現在畫的是哪一檔、哪個週期（換檔或換週期、新的資料還沒到時，跳動的 K 棒不能改到舊的圖）。 */
  let shown = '';
  let decimals = 2;
  let offBar = () => {};
  let offAction = () => {};
  let maFrame = 0;

  const toCandle = (b: Bar, id: InstrumentId): CandlestickData<Time> => {
    const scale = 10 ** decimals;
    return { time: chartTime(b.start, id) as UTCTimestamp, open: b.open / scale, high: b.high / scale, low: b.low / scale, close: b.close / scale };
  };
  const toVolume = (b: Bar, id: InstrumentId): HistogramData<Time> => ({ time: chartTime(b.start, id) as UTCTimestamp, value: b.volume, color: b.close >= b.open ? colors.volumeUp : colors.volumeDown });

  const label = () => {
    const id = current ?? '';
    const name = current ? context.data.quote(current)?.name ?? '' : '';
    holder.setAttribute('aria-label', `K 線圖：${id} ${name}，${chosen.label}${chosen.adjusted ? '（還原權息）' : ''}，${bars.length} 根`);
    holder.dataset.instrument = id;
    holder.dataset.interval = chosen.interval;
    holder.dataset.adjusted = String(chosen.adjusted);
    holder.dataset.bars = String(bars.length);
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
      volume: [volumeOf(true), volumeOf(false)], ma: ma.options().color,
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
    const id = current;
    if (volumeChanged && id && shown.startsWith(`${id}|`)) volume.setData(bars.map((b) => toVolume(b, id)));
    showColors();
  });
  themeWatcher.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] });
  showColors();

  const drawMa = async () => {
    maFrame = 0;
    if (!maOn || !current || bars.length === 0) { ma.setData([]); return; }
    const id = current;
    const compute = await context.data.indicator('ma');
    if (id !== current) return;
    const n = bars.length;
    const input = { start: new Float64Array(n), open: new Float64Array(n), high: new Float64Array(n), low: new Float64Array(n), close: new Float64Array(n), volume: new Float64Array(n) };
    const scale = 10 ** decimals;
    bars.forEach((b, i) => { input.start[i] = b.start; input.open[i] = b.open / scale; input.high[i] = b.high / scale; input.low[i] = b.low / scale; input.close[i] = b.close / scale; input.volume[i] = b.volume; });
    const out = compute(input, { period }).ma!;
    const data: LineData<Time>[] = [];
    bars.forEach((b, i) => { const v = out[i]!; if (!Number.isNaN(v)) data.push({ time: chartTime(b.start, id) as UTCTimestamp, value: v }); });
    ma.setData(data);
  };
  const scheduleMa = () => { if (!maFrame) maFrame = requestAnimationFrame(() => void drawMa()); };
  let redrawFrame = 0;
  const redraw = () => {
    redrawFrame = 0;
    const id = current;
    if (!id) return;
    candles.setData(bars.map((x) => toCandle(x, id)));
    volume.setData(bars.map((x) => toVolume(x, id)));
    status.textContent = '';
    label();
    scheduleMa();
  };
  const scheduleRedraw = () => { if (!redrawFrame) redrawFrame = requestAnimationFrame(redraw); };
  const cancelRedraw = () => { cancelAnimationFrame(redrawFrame); redrawFrame = 0; };

  maBox.addEventListener('change', () => { maOn = maBox.checked; save({ ma: maOn }); void drawMa(); });
  maPeriod.addEventListener('change', () => {
    const v = Math.round(Number(maPeriod.value));
    if (v >= 1 && v <= 400) { period = v; save({ period }); void drawMa(); } else maPeriod.value = String(period);
  });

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
    const historical = i >= 0 && i < bars.length - 1 && bars[i]!.start === updated.start;
    if (i >= 0 && bars[i]!.start === updated.start) bars[i] = updated;
    else if (i === bars.length - 1) bars.push(updated);
    else {
      // 比後面的晚到、圖上還沒有的一根（伺服器盤中向來源回補今天前面的 1 分 K 時一根一根推來，也可能比圖上第一根還早）：
      // 圖表的 update 只能改最後一根或已經有的，插不進去，所以插進 bars、下一個畫面整段重畫一次（回補一次推來幾百根，
      // 合成一次重畫；第四輪審查 R4-S1、R4-S2）。不捲動，使用者看的位置留著。
      bars.splice(i + 1, 0, updated);
      scheduleRedraw();
      return;
    }
    if (redrawFrame) { scheduleRedraw(); return; } // 整段重畫還沒做：圖表裡還沒有插進去的那幾根，改 bars 就好
    candles.update(toCandle(updated, id), historical);
    volume.update(toVolume(updated, id), historical);
    status.textContent = '';
    label();
    scheduleMa();
  };

  /** keepView：資料重拿（連上之後、換日、新的除權息）時不捲回最新，使用者拉回去看的位置留著（第二輪審查 R2-N1）。 */
  async function load(painted?: Promise<void>, keepView = false): Promise<void> {
    const id = current;
    if (!id) return;
    const my = ++token;
    status.textContent = '';
    const want = chosen;
    let result;
    for (let attempt = 0; ; attempt++) {
      try {
        result = await context.data.series(id, want.interval, want.adjusted);
        break;
      } catch (error) {
        void error;
        if (my !== token) return;
        // 圖上不留前一檔（或前一個週期）的 K 線：報價是新的、圖是舊的容易看錯。重新連上時會再拿一次（onStale；審查 R1-S2）。
        cancelRedraw();
        bars = [];
        shown = '';
        candles.setData([]);
        volume.setData([]);
        ma.setData([]);
        label();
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
    decimals = context.data.quote(id)?.priceDecimals ?? 2;
    cancelRedraw();
    bars = result.bars;
    candles.applyOptions({ priceFormat: { type: 'price', precision: decimals, minMove: 1 / 10 ** decimals } });
    // 圖上原本是同一檔同一週期才留著使用者看的位置；換檔、換週期那一次沒畫出來（拿不到、被蓋掉），由重拿畫上的也捲到最新（第三輪審查 R3-S3）
    const sameView = shown === `${id}|${modeKey(want)}`;
    shown = `${id}|${modeKey(want)}`;
    candles.setData(bars.map((b) => toCandle(b, id)));
    volume.setData(bars.map((b) => toVolume(b, id)));
    chart.timeScale().applyOptions({ timeVisible: want.interval.endsWith('m') && want.interval !== '1mo', secondsVisible: false });
    label();
    context.perf.chartSet(id, want.interval, want.adjusted, result.origin);
    if (!bars.length) status.textContent = '還沒有這個週期的 K 線';
    if (!keepView || !sameView) chart.timeScale().scrollToRealTime();
    void drawMa();
    showColors(); // 給測試讀的，放在量測（chartSet）之後
  }

  // 連上之後（分 K）、換日之後（全部），手上的 K 線可能少了一段：重新拿（資料中心已經丟掉不完整的那份；審查 R1-M2）。
  // 拿不到的那一次（R1-S2）也在連上之後重試：圖是空的，任何週期都重拿。
  const offStale = context.data.onStale((scope) => {
    if (!current) return;
    if (scope === 'all' || isMinuteMode(chosen) || shown === '') void load(undefined, true);
  });

  return {
    setInstrument(id) {
      if (id === current) return;
      current = id;
      offBar();
      offAction();
      offBar = context.data.onBar(id, onBar);
      offAction = context.data.onAction(id, () => { if (chosen.adjusted) void load(undefined, true); });
      // 換了一檔：資料先開始拿，畫圖等價格那個畫面畫出來（主要資訊先出）。只換週期時不用等。
      void load(afterPaint());
    },
    dispose() {
      themeWatcher.disconnect();
      lockListeners.delete(onLock);
      document.removeEventListener('pointerdown', onOutside);
      offBar();
      offAction();
      offStale();
      cancelAnimationFrame(maFrame);
      cancelRedraw();
      token++;
      chart.remove();
      root.replaceChildren();
    },
  };
};

export const panels = { kline: createKline };
