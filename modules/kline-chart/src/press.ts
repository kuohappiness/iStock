// 手機 K 線的「長按看那一根」（docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁，草稿 P09）：
// 手指長按出現十字線（圖表庫的追蹤模式），左上角浮出一塊寫那一根的「時、開、高、低、收、量」（一行兩個），價格照和昨收比的漲跌上色，右下「關閉」。
// 那一塊的「時」只寫時刻（09:40），日 K 以上寫日期；時間軸上十字線的標籤寫日期加時刻（12/14 09:40），日 K 以上只寫日期。
// 前半是純計算（Node 也載得了），createPressBox 才碰 DOM。
import { chartTime, formatLots, formatPrice, formatYi, marketDays, minutesOf, parseInstrumentId } from '@istock/sdk';
import type { Bar, Quote, ChartInterval, InstrumentId } from '@istock/sdk';

const pad = (n: number) => String(n).padStart(2, '0');

/** 十字線在時間軸上的標籤：分 K 寫 12/14 09:40，日、週 K 寫 2026/12/14，月 K 寫 2026/12（seconds 是圖上的時間，當地時間當成 UTC）。 */
export function axisTime(seconds: number, interval: ChartInterval): string {
  const t = new Date(seconds * 1000);
  const y = t.getUTCFullYear(), mo = pad(t.getUTCMonth() + 1), d = pad(t.getUTCDate());
  if (interval === '1mo') return `${y}/${mo}`;
  if (minutesOf(interval) !== undefined) return `${mo}/${d} ${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`;
  return `${y}/${mo}/${d}`;
}

/** 那一塊的「時」：分 K 只寫時刻（09:40），日、週 K 寫 12/14，月 K 寫 2026/12。 */
export function pressTime(seconds: number, interval: ChartInterval): string {
  const t = new Date(seconds * 1000);
  if (interval === '1mo') return `${t.getUTCFullYear()}/${pad(t.getUTCMonth() + 1)}`;
  if (minutesOf(interval) !== undefined) return `${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`;
  return `${pad(t.getUTCMonth() + 1)}/${pad(t.getUTCDate())}`;
}

/** 盤外的那一根（美股的夜盤、盤前、盤後）。 */
export const outsideBar = (bar: Bar): boolean => marketDays(parseInstrumentId(bar.instrument).venue).at(bar.start)?.extended === true;

/**
 * 那一根的「昨收」（上色用）：分 K 是前一個交易日（skip 的不算：有盤外時段的市場只看正規盤）最後一根的收盤（同一天的每一根都和同一個昨收比），
 * 日 K 以上是前一根的收盤（第一根用 before：範圍以前、給均線暖機的最後一根）。期貨今天的那幾根和參考價比，由呼叫的人先換掉。前面沒有資料時 undefined（不上色）。
 */
export function referenceClose(bars: readonly Bar[], at: number, interval: ChartInterval, before?: Bar, skip: (bar: Bar) => boolean = () => false): number | undefined {
  const bar = bars[at];
  if (!bar) return undefined;
  if (minutesOf(interval) === undefined) return at > 0 ? bars[at - 1]!.close : before?.close;
  // 比交易日、不比日期：期貨的夜盤過了午夜還是同一天
  for (let i = at - 1; i >= 0; i--) if (bars[i]!.tradingDay !== bar.tradingDay && !skip(bars[i]!)) return bars[i]!.close;
  return undefined;
}

/**
 * 期貨今天那一根的漲跌和參考價（前一天的結算價）比，不是前一根的收盤：和自選股、報價寫的一樣。今天的日 K 與分 K 用報價的參考價；
 * 以前的日子手上沒有那天的，週 K、月 K 跨好幾天，都是 undefined（照舊用 referenceClose）。上次存著先畫的報價（cached）不算。
 */
export function futureReference(kind: string | undefined, interval: ChartInterval, bar: Pick<Bar, 'tradingDay'>, q: Pick<Quote, 'cached' | 'tradingDay' | 'referencePrice'> | undefined): number | undefined {
  if (kind !== 'future' || interval === '1w' || interval === '1mo') return undefined;
  return q && !q.cached && q.tradingDay === bar.tradingDay ? q.referencePrice : undefined;
}

export type Dir = 'up' | 'down' | 'flat';
export interface PressInfo {
  time: string;
  /** 開、高、低、收（照這個順序），各自和昨收比的方向。 */
  prices: { label: string; value: string; dir: Dir }[];
  /** 量（張，期貨是口，美股是股）；指數是成交金額（寫到「億」）。 */
  volume: string;
  /** 量那一格的標籤：股票「量」、指數「金額」。 */
  volumeLabel: string;
}

/** 長按那一塊要寫的字。價格是整數（照 decimals 位小數），還原 K 有小數先四捨五入；ref 沒有時都不上色。 */
export function pressInfo(bar: Bar, ref: number | undefined, decimals: number, interval: ChartInterval, id: InstrumentId, amount = false, kind = ''): PressInfo {
  const r = ref === undefined ? undefined : Math.round(ref);
  const price = (label: string, v: number) => {
    const p = Math.round(v);
    const dir: Dir = r === undefined || p === r ? 'flat' : p > r ? 'up' : 'down';
    return { label, value: formatPrice(p, decimals), dir };
  };
  return {
    time: pressTime(chartTime(bar.start, id, interval), interval),
    prices: [price('開', bar.open), price('高', bar.high), price('低', bar.low), price('收', bar.close)],
    volume: amount ? formatYi(bar.turnover) : formatLots(bar.volume, { kind, instrument: id }),
    volumeLabel: amount ? '金額' : '量',
  };
}

const rgbOf = (color: string): number[] | undefined => {
  const c = color.trim();
  let m = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(c);
  if (m) return m.slice(1, 4).map((h) => parseInt(h + h, 16));
  m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})(?:[0-9a-f]{2})?$/i.exec(c);
  if (m) return m.slice(1, 4).map((h) => parseInt(h, 16));
  m = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i.exec(c);
  if (m) return m.slice(1, 4).map(Number);
  return undefined;
};

/**
 * 看起來半透明的顏色（時間軸標籤的底色）：color 以 amount 的比例疊在 base（圖的底色）上，算成不透明的色碼。
 * 不直接用透明色：圖表庫照底色挑字的顏色時不看透明度，深色主題會變成黑字疊在暗的底上。看不懂的顏色原樣回傳。
 */
export function blend(color: string, base: string, amount: number): string {
  const a = rgbOf(color), b = rgbOf(base);
  if (!a || !b) return color.trim();
  const t = Math.min(1, Math.max(0, amount));
  return `#${a.map((v, i) => Math.round(v * t + b[i]! * (1 - t)).toString(16).padStart(2, '0')).join('')}`;
}

export interface PressBox {
  readonly element: HTMLElement;
  /** roll 是換月那一根調了多少（rolls.ts rollText），其他的沒有。 */
  show(info: PressInfo, roll?: string): void;
  hide(): void;
  readonly shown: boolean;
}

/** 左上角那一塊；點「關閉」呼叫 onClose（收掉十字線）。 */
export function createPressBox(onClose: () => void): PressBox {
  const box = document.createElement('div');
  box.className = 'kl-press num';
  box.hidden = true;
  box.dataset.testid = 'kline-press';
  const rows = document.createElement('dl');
  rows.className = 'kl-press-rows';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'kl-press-close';
  close.textContent = '關閉';
  // 圖表在 pointerdown 就開始處理手勢：在這一塊上按下不要傳給圖表
  for (const type of ['pointerdown', 'touchstart', 'mousedown'] as const) box.addEventListener(type, (e) => e.stopPropagation());
  close.addEventListener('click', () => onClose());
  box.append(rows, close);
  const row = (label: string, value: string, dir?: Dir) => {
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.textContent = value;
    if (dir) dd.dataset.dir = dir;
    return [dt, dd];
  };
  return {
    element: box,
    show(info, roll) {
      // 一行兩個：時 開／高 低／收 量
      rows.replaceChildren(...row('時', info.time), ...info.prices.flatMap((p) => row(p.label, p.value, p.dir)), ...row(info.volumeLabel, info.volume), ...(roll ? row('換月', roll) : []));
      box.hidden = false;
      box.parentElement?.classList.add('kl-pressing');
    },
    hide() { box.hidden = true; box.parentElement?.classList.remove('kl-pressing'); },
    get shown() { return !box.hidden; },
  };
}
