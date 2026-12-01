// K 線圖面板（docs/tasks/skeleton.md 5b）：Lightweight Charts v5。
// - 週期選單直接列出 1 分、5 分、60 分與日、還原日、週、還原週、月、還原月，一次就切到；分 K 沒有還原。
// - 切換個股與週期都只換資料、不重建圖表（藍圖第 6 節第 5 點；5-4、5-21 檢查 canvas 還是同一個畫面元素）。
// - 可以疊均線（運算模組 istock.indicator-ma，💡 預設 20 根），用圖上畫的那一條序列算：還原的圖疊的是還原價的均線。
// - 建圖時把 layout.attributionLogo 設成 false：預設是開的，點了會把網頁的網址送給 TradingView（〈平台事實〉）；
//   作者與連結放在關於頁（D-004 第 4 點）。圖的外框帶無障礙標籤：商品、週期、是不是還原與根數。
// - 一根收完之後晚到的成交改的是同一個 start 的那一根（historicalUpdate），不是最後一根（5-6）。
// 這個檔在 Node 也要載得了（說明書的檢查）：Lightweight Charts 在建圖時才用到 DOM。
import { CandlestickSeries, createChart, CrosshairMode, HistogramSeries, LineSeries } from 'lightweight-charts';
import type { CandlestickData, HistogramData, IChartApi, ISeriesApi, LineData, Time, UTCTimestamp } from 'lightweight-charts';
import { afterPaint, chartTime } from '@istock/sdk';
import type { Bar, ChartInterval, InstrumentId, Panel, PanelContext, PanelFactory, SwitchInput } from '@istock/sdk';

export interface ChartMode { interval: ChartInterval; adjusted: boolean; label: string }

/** 週期選單（💡 日、週、月各有原始與還原，直接列出來）。 */
export const MODES: readonly ChartMode[] = [
  { interval: '1m', adjusted: false, label: '1分' },
  { interval: '5m', adjusted: false, label: '5分' },
  { interval: '60m', adjusted: false, label: '60分' },
  { interval: '1d', adjusted: false, label: '日' },
  { interval: '1d', adjusted: true, label: '還原日' },
  { interval: '1w', adjusted: false, label: '週' },
  { interval: '1w', adjusted: true, label: '還原週' },
  { interval: '1mo', adjusted: false, label: '月' },
  { interval: '1mo', adjusted: true, label: '還原月' },
];
export const DEFAULT_MA = 20;
const KEY = 'istock.kline';

const UP = '#ef4b4b';
const DOWN = '#25b073';

const modeKey = (m: Pick<ChartMode, 'interval' | 'adjusted'>) => `${m.interval}${m.adjusted ? '+adj' : ''}`;
const isMinuteMode = (m: Pick<ChartMode, 'interval'>) => m.interval === '1m' || m.interval === '5m' || m.interval === '60m';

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
  const status = document.createElement('div');
  status.className = 'kl-status';
  root.append(bar, holder, status);

  let saved: { chosen?: string; ma?: boolean; period?: number } = {};
  try { saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as typeof saved; } catch { /* 用預設 */ }
  let chosen: ChartMode = MODES.find((m) => modeKey(m) === saved.chosen) ?? MODES[3]!;
  let maOn = saved.ma ?? true;
  let period = saved.period && saved.period >= 1 && saved.period <= 400 ? saved.period : DEFAULT_MA;
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify({ chosen: modeKey(chosen), ma: maOn, period })); } catch { /* 存不了也照常 */ } };

  const buttons = MODES.map((m) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = m.label;
    b.dataset.mode = modeKey(m);
    const choose = (input: SwitchInput) => {
      if (modeKey(m) === modeKey(chosen)) return;
      chosen = m;
      save();
      markButtons();
      if (current) context.perf.begin(current, input);
      void load();
    };
    b.addEventListener('pointerup', (e) => { if (e.button === 0) choose({ timeStamp: e.timeStamp, kind: 'pointer', repeat: false }); });
    b.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose({ timeStamp: e.timeStamp, kind: 'key', repeat: e.repeat }); } });
    bar.append(b);
    return b;
  });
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
  bar.append(maLabel);
  const markButtons = () => { for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.mode === modeKey(chosen))); };
  markButtons();

  const chart: IChartApi = createChart(holder, {
    autoSize: true,
    layout: { attributionLogo: false, background: { color: '#0f1115' }, textColor: '#b8bec7' },
    grid: { vertLines: { color: '#1b1f26' }, horzLines: { color: '#1b1f26' } },
    rightPriceScale: { borderColor: '#262b33' },
    timeScale: { borderColor: '#262b33', rightOffset: 4 },
    crosshair: { mode: CrosshairMode.Normal },
  });
  const candles: ISeriesApi<'Candlestick'> = chart.addSeries(CandlestickSeries, { upColor: UP, downColor: DOWN, borderUpColor: UP, borderDownColor: DOWN, wickUpColor: UP, wickDownColor: DOWN });
  const volume: ISeriesApi<'Histogram'> = chart.addSeries(HistogramSeries, { priceScaleId: 'vol', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false });
  chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
  const ma: ISeriesApi<'Line'> = chart.addSeries(LineSeries, { color: '#e0a43a', lineWidth: 1, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false });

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
  const toVolume = (b: Bar, id: InstrumentId): HistogramData<Time> => ({ time: chartTime(b.start, id) as UTCTimestamp, value: b.volume, color: b.close >= b.open ? 'rgba(239,75,75,0.45)' : 'rgba(37,176,115,0.45)' });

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

  maBox.addEventListener('change', () => { maOn = maBox.checked; save(); void drawMa(); });
  maPeriod.addEventListener('change', () => {
    const v = Math.round(Number(maPeriod.value));
    if (v >= 1 && v <= 400) { period = v; save(); void drawMa(); } else maPeriod.value = String(period);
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
    try {
      result = await context.data.series(id, want.interval, want.adjusted);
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
      status.textContent = '拿不到 K 線（連不上伺服器？）';
      return;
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
