// 圖面（docs/tasks/drawing.md 第 3 段；設計 docs/plans/drawing.md 3.1、3.2、5.1、5.2、6.2）：K 線圖交給別的模組、畫在 K 線上的介面。
// - K 線圖只提供圖面，不認得任何一種線；畫線模組、之後的到價提醒線、指標的買賣訊號都是「登記一層」。
// - 每一層和 K 棒在同一格畫面裡一起畫（Lightweight Charts 的 series primitive），用螢幕實際的點（bitmap 座標與像素比）。
// - 兩種事件分開送：資料變了（換股、換週期、補了資料、跳動）與畫面變了（縮放、拖動、大小、價格區間）；圖層照這兩種做快取。
// - 滑鼠與手指：按下去時由上往下問每一層要不要這一下；要的那一層拿走，圖不拖、不出十字線；沒有人要就照原本的行為。
// 型別不綁 DOM（SDK 也給伺服器用）：裝置上的 Element 是 HTMLElement、Context 是 CanvasRenderingContext2D。
import type { Bar, ContinuousRoll, InstrumentId } from '@istock/model';
import type { ChartInterval, DeviceData, SettingsAccess } from './index.ts';
import type { TodayView } from './today.ts';

/**
 * 點一下（設計 6.2）：手指與觸控筆移動不到 10 點、0.24 秒內放開；滑鼠移動不到 4 點。圖面照這個判斷 tap，
 * 圖層判斷「按著動了多少才算拖」也用同一組（畫線第 6 段：手指晃一點不算拖線）。
 */
export const SURFACE_TAP = { slop: { touch: 10, mouse: 4 }, ms: 240 } as const;

/** 圖上的資料：看的那一檔、那個週期的 K 棒。 */
export interface SurfaceData {
  readonly instrument: InstrumentId;
  readonly interval: ChartInterval;
  readonly adjusted: boolean;
  /** 這張圖照換月調平過（SeriesResult.rolls）：以前的價格是調平後的，要換回真價照它算。沒有就是沒換月的商品。 */
  readonly rolls?: readonly ContinuousRoll[] | undefined;
  readonly priceDecimals: number;
  /**
   * 圖上畫的 K 棒，照時間排（價格是看的那種圖的：還原的圖是還原價；整數＝實際價格 × 10^priceDecimals）。可能是空的（還沒有這個週期的 K 線、拿不到）。
   * 已經載入的 K 棒之間少了的（冷門股沒成交的分鐘、暫停交易的日子）圖上不留空格（畫線第 3 段的決定，結果檔）：第 i 根就是圖上的第 i 根。
   * 這是圖自己的那一串，跳動時就地改（dataChanged 的 change 說從哪一根起變了）：要留著比較的話自己複製。
   */
  readonly bars: readonly Bar[];
}

/** 資料怎麼變：all 是整段換掉（換股、換週期、重拿、插進回補的一根）；tail 是 from 以後的幾根變了（跳動、接上新的一根）。 */
export type SurfaceChange = { readonly kind: 'all' } | { readonly kind: 'tail'; readonly from: number };

/**
 * 現在的畫面：座標都是 CSS 像素，K 線那一格的左上角是 (0, 0)。
 * 橫軸用「第幾根」（slot）：第 i 根的中心是 i，[i − 0.5, i + 0.5) 是第 i 根涵蓋的時間，和 @istock/model/drawing 的 slotView 一樣；
 * 可以是小數、負的（還沒載入的以前）或超過最後一根（未來）。兩張 K 線同步時圖上有別檔的時間的空格，這裡已經換算好，圖層不用管。
 */
export interface SurfaceView {
  /** K 線那一格的大小（不含價格軸、時間軸、成交量那一格）。 */
  readonly width: number;
  readonly height: number;
  /** 一根 K 棒多寬（K 棒之間的距離）。 */
  readonly barSpacing: number;
  /** 第幾根 → 橫座標。 */
  xOf(slot: number): number;
  /** 橫座標 → 第幾根（落在同步的空格裡時是左邊那一根的右緣，i + 0.5）。 */
  slotAt(x: number): number;
  /** 價格（實際價格，看的那種圖的）→ 縱座標；圖上沒有 K 棒時是 undefined。 */
  yOf(price: number): number | undefined;
  /** 縱座標 → 價格；圖上沒有 K 棒時是 undefined。 */
  priceAt(y: number): number | undefined;
  /** 看得到的範圍（第幾根，含露出一部分的）；圖上沒有 K 棒時是 undefined。 */
  readonly visible: { readonly from: number; readonly to: number } | undefined;
}

/** 畫的那一格交給圖層的畫布。 */
export interface SurfaceFrame<Context = unknown> {
  /** 畫布（裝置上是 CanvasRenderingContext2D）：座標是螢幕實際的點（bitmap），K 線那一格的左上角是 (0, 0)。圖層畫完要還原自己改的狀態（save／restore）。 */
  readonly context: Context;
  /** CSS 像素 → 實際的點：x 乘 pixelRatio.x、y 乘 pixelRatio.y（150% 縮放是 1.5）。 */
  readonly pixelRatio: { readonly x: number; readonly y: number };
  /** 畫布大小（實際的點）。 */
  readonly width: number;
  readonly height: number;
  readonly view: SurfaceView;
}

/** 軸上的一個標籤：位置用價格（價格軸）或第幾根（時間軸），畫的那一格才換成座標，和 K 棒同一格。 */
export interface SurfaceLabel {
  /** 價格軸：實際價格（看的那種圖的）；時間軸：第幾根。 */
  readonly at: number;
  readonly text: string;
  readonly color: string;
  readonly background: string;
}

/** 滑鼠或手指的一下：座標是 CSS 像素，K 線那一格的左上角是 (0, 0)（可能在那一格外面：拿走之後拖出去）。 */
export interface SurfacePointer {
  readonly x: number;
  readonly y: number;
  readonly kind: 'mouse' | 'touch' | 'pen';
  /** 按的是哪一顆（0 左鍵、2 右鍵；手指是 0）。 */
  readonly button: number;
  readonly shift: boolean;
  readonly alt: boolean;
  readonly ctrl: boolean;
  readonly meta: boolean;
  readonly timeStamp: number;
}

/** 焦點在 K 線面板裡時按的鍵。 */
export interface SurfaceKey {
  readonly key: string;
  readonly code: string;
  readonly shift: boolean;
  readonly alt: boolean;
  readonly ctrl: boolean;
  readonly meta: boolean;
  readonly repeat: boolean;
}

/**
 * 登記在圖面上的一層。每個方法都是選用的；任何一個丟錯，圖面記一筆（只記圖層的位置與錯誤的種類，不記內容）、
 * 照樣畫 K 棒與其他層，這一層這一次當成沒畫、沒要（一層壞了不讓整張圖停掉）。
 */
export interface SurfaceLayer<Context = unknown> {
  /** 資料變了。登記時圖上已經有資料的，登記完馬上叫一次（all）。 */
  dataChanged?(data: SurfaceData, change: SurfaceChange): void;
  /** 畫面變了（縮放、拖動、大小、價格區間、同步的空格）：在畫那一格之前叫，每一格最多一次，沒變不叫。 */
  viewChanged?(view: SurfaceView): void;
  /**
   * 今天那一塊（今日走勢接在今天的 K 棒右邊，電腦版第 6 段）的座標變了、接上或拖離（undefined）：和 K 棒同一格叫，沒變不叫。
   * 登記時已經接著的，登記完馬上叫一次。
   */
  todayChanged?(today: TodayView | undefined): void;
  /** 和 K 棒同一張畫布、同一格畫，疊在 K 棒與均線上面。資料或畫面變了才會重畫。 */
  draw?(frame: SurfaceFrame<Context>): void;
  /**
   * 畫在十字線那一張畫布（draw 的上面）：游標一移動就重畫這一張（K 棒那一張不重畫），
   * 給滑鼠指著、選取中、正在拖的那一條（設計 5.2 第 5 點）；其他的放 draw。
   */
  drawTop?(frame: SurfaceFrame<Context>): void;
  /** 價格軸、時間軸上的標籤：每一格畫之前讀一次；沒變的時候回同一個陣列（圖面才不用比內容）。 */
  priceLabels?(): readonly SurfaceLabel[];
  timeLabels?(): readonly SurfaceLabel[];
  /** 游標停在 K 線那一格上、沒按著：指到這一層的東西時回游標的樣子（CSS cursor，例如 pointer），沒指到回 undefined。 */
  hover?(pointer: SurfacePointer): string | undefined;
  /**
   * 不再 hover 了：游標離開 K 線那一格（或整個面板），或按下去被某一層拿走（每一層都收到，包括拿走的那一層，在它的 pointerDown 之後）。
   * 移上去變亮的、跟著游標的預覽要收掉；下一次 hover 要等游標再移動。
   */
  leave?(): void;
  /**
   * 按下去（在 K 線那一格裡；滑鼠只問左鍵；圖上已經有別的手指、筆或滑鼠按著時不問）：回 true 是這一下歸這一層，圖不拖、不出十字線，到放開為止的 pointerMove、pointerUp 只給這一層。
   * 由上往下問，第一個要的拿走。不要的照原本的行為：拖是拖圖、長按是十字線（設計 6.2）。
   */
  pointerDown?(pointer: SurfacePointer): boolean;
  /** 拿走的這一下移動了：每個移動事件送一次，給的是那個事件合併的最後一個位置（設計 5.4）；要省的話自己留到畫的那一格再算。 */
  pointerMove?(pointer: SurfacePointer): void;
  pointerUp?(pointer: SurfacePointer): void;
  /** 拿走的這一下被取消（放上第二根手指、瀏覽器收走、視窗失去焦點、滑鼠已經沒按著（放開沒送到）、這一層被拿掉、面板關掉）。 */
  pointerCancel?(): void;
  /**
   * 沒有圖層拿走的一下是「點一下」（沒怎麼移動、很快放開；手指 10 點、0.24 秒以內，滑鼠 4 點以內）：由上往下問，回 true 就不再問下一層。
   * 圖照樣收到這一下（沒選工具時點一下是選取，設計 6.2）。
   */
  tap?(pointer: SurfacePointer): boolean;
  /** 焦點在 K 線面板裡、不在輸入框時按鍵：由上往下問，回 true 是用掉了，K 線不再當成自己的快捷鍵。 */
  keyDown?(key: SurfaceKey): boolean;
  /**
   * 放開按鍵（例如 Shift、Alt 放開時預覽要換回來）：每一層都會收到，不能用掉；打字中的輸入框裡的不送。
   * 焦點離開面板後才放開的收不到：修飾鍵以每次 pointerMove 帶的 shift、alt 為準。
   */
  keyUp?(key: SurfaceKey): void;
}

/** 一張 K 線圖的圖面（同一檔的兩張圖各有一個，圖層各自登記、收到同一份資料）。 */
export interface ChartSurface<Element = object, Context = unknown> {
  /** 登記一層：z 大的畫在上面、先問滑鼠與按鍵；一樣大的後登記的在上面。回傳拿掉這一層的函式。 */
  addLayer(layer: SurfaceLayer<Context>, z?: number): () => void;
  /** 圖上現在的資料；還沒有（剛打開、拿不到）是 undefined。 */
  data(): SurfaceData | undefined;
  /** 現在的畫面；圖還沒畫過是 undefined。 */
  view(): SurfaceView | undefined;
  /** 今天那一塊的座標（today.ts）；今日走勢沒接在這張圖上時是 undefined。這一塊在 K 線那一格的外面：圖層的 draw 畫不到。 */
  today?(): TodayView | undefined;
  /** 請圖下一格重畫（合併：一格最多畫一次；沒有層的時候什麼都不做）。 */
  requestDraw(): void;
  /**
   * 疊在 K 線那一格上的一塊畫面（放工具列、浮動的小工具、打字的框），大小和 K 線那一格一樣、跟著它變。
   * 本身不攔滑鼠：放進去的元素要自己開 pointer-events。
   */
  readonly overlay: Element;
  /** 手機（一次一頁）或電腦與 iPad 的多面板。 */
  readonly layout: 'phone' | 'desktop';
}

/** 主程式交給圖層提供者的（說明書的 provides.layers）。 */
export interface LayerContext<Element = object, Context = unknown> {
  readonly surface: ChartSurface<Element, Context>;
  readonly data: DeviceData;
  /** 這個模組自己的跟著人走的設定。 */
  readonly settings: SettingsAccess;
  readonly layout: 'phone' | 'desktop';
  /** 這張圖的面板在版面裡的名稱（PanelContext.key）：存這張圖自己的東西用。 */
  readonly key: string;
}

/** 一個圖層提供者：每張 K 線圖建一個，跟著那張圖關掉。 */
export interface LayerProvider {
  dispose(): void;
}

export type LayerFactory<Element = object, Context = unknown> = (context: LayerContext<Element, Context>) => LayerProvider;

/** 面板放好的圖層提供者（PanelContext.layers 回傳的）。 */
export interface LayerHost {
  dispose(): void;
}

/**
 * 銳利的線（設計 5.3）：寬 width 個實際的點的水平或垂直線，中心放在哪裡才會剛好蓋滿整數個點（不會變成兩條半透明的線）。
 * media 是 CSS 像素的座標、ratio 是像素比；回傳實際的點的座標（線的中心）。取整和圖表畫 K 棒一樣（Math.round(media × ratio) 那一點），
 * 線才會剛好蓋在 K 棒的影線上：寬是奇數時中心在那一點的中央（n + 0.5），偶數時在那一點的左邊。
 */
export function crispLine(media: number, ratio: number, width = 1): number {
  const w = Math.max(1, Math.round(width));
  const at = Math.round(media * ratio);
  return w % 2 === 1 ? at + 0.5 : at;
}

/** 線寬（CSS 像素）換成實際的點，至少 1 點：1 像素的線在 150% 是 1 點、在 200% 是 2 點（設計 5.3）。 */
export const bitmapWidth = (media: number, ratio: number): number => Math.max(1, Math.floor(media * ratio));
