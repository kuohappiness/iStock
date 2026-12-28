// 今天那一塊（docs/tasks/desktop-layout.md 第 6 段；docs/plans/ui-design.md〈今日走勢〉）：K 線圖在今天的 K 棒與價格軸之間讓出一塊，
// 讓別的面板（今日走勢）接上去，像把今天那根 K 棒攤開成分時。三邊各管各的：
// - K 線圖（主人）：讓出位置、交出座標（TodaySlot，PanelContext.today.offer）。不認得接上來的是哪個面板。
// - 接上來的面板（客人）：照座標畫（PanelContext.scale），自己不訂價格軸，把今天的高低告訴主人（fit），價格範圍才放得下。
// - 版面：哪個面板可以接、接上去、拖離、記住狀態。不認得座標。
// 圖層（畫線）也拿得到同一份座標（ChartSurface.today）：線延伸進今天時用（docs/plans/drawing.md 第 ② 層）。
// 型別不綁 DOM（SDK 也給伺服器用）：裝置上的 Element 是 HTMLElement。
import type { InstrumentId } from '@istock/model';

/** 今天那一塊裡的一段高度（CSS 像素，從 K 線那一格的最上面算起）。 */
export interface TodayBand { readonly top: number; readonly height: number }

/**
 * 今天那一塊的座標：都是 CSS 像素，那一塊的左上角是 (0, 0)。上緣和 K 線那一格對齊，所以縱座標和圖面的 SurfaceView 是同一個；
 * 左緣緊接 K 線那一格的右緣，所以橫座標加上 SurfaceView.width 就是圖面的橫座標。
 */
export interface TodayView {
  /** 圖上畫的那一檔（換股後新的 K 線還沒到時沒有座標，TodayScale.view 是 undefined）。 */
  readonly instrument: InstrumentId;
  readonly width: number;
  /** K 線、成交量、時間軸各在哪一段高度。 */
  readonly price: TodayBand;
  readonly volume: TodayBand;
  readonly axis: TodayBand;
  /** 今天盤中總共幾分鐘（台股 270）。 */
  readonly minutes: number;
  /** 開盤後第幾分鐘（可以是小數；0 是開盤、minutes 是收盤，超出的算在兩端）→ 橫座標；minuteAt 反過來，也夾在 0～minutes。 */
  xOf(minute: number): number;
  minuteAt(x: number): number;
  /** 價格（實際價格，和 SurfaceView 一樣；還原的圖上今天的還原價就是實際價格）→ 縱座標；圖上沒有 K 棒時是 undefined。 */
  yOf(price: number): number | undefined;
  priceAt(y: number): number | undefined;
  /** 價格軸上有刻度的價位（實際價格）：橫格線照這個畫，和 K 線的接成一條。 */
  readonly ticks: readonly number[];
}

/** 接在 K 線旁邊的面板拿到的座標（PanelContext.scale）。看哪一檔由主人決定：主程式照 instrument() 叫面板的 setInstrument。 */
export interface TodayScale {
  /** 主人現在看的那一檔（包括固定看的）；還沒選過是 undefined。 */
  instrument(): InstrumentId | undefined;
  onInstrument(listener: (instrument: InstrumentId) => void): () => void;
  /** 現在的座標；圖還沒畫過、換股後新的 K 線還沒到時是 undefined。 */
  view(): TodayView | undefined;
  /** 座標變了（K 線縮放、換股、大小、價格範圍）：在 K 線畫那一格的同時叫，當場重畫就和 K 棒同一格。沒變不叫。 */
  onChange(listener: (view: TodayView | undefined) => void): () => void;
  /**
   * 今天的最高、最低（實際價格）：主人的價格範圍要放得下。只在主人畫的是同一檔時算數；undefined 是拿掉。
   */
  fit(range: { instrument: InstrumentId; high: number; low: number } | undefined): void;
}

/** 落點：視窗座標（CSS 像素），拖到這個範圍裡放開就接上。 */
export interface TodayZone { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number }

/** 主人讓出來的那一塊（PanelContext.today.offer 交給版面）。 */
export interface TodaySlot<Element = object> {
  /** 放客人的那一塊畫面；沒打開時不佔位置。 */
  readonly element: Element;
  /** 打開（讓出位置）或收起來。 */
  open(on: boolean): void;
  /** 拖到哪裡算接上；現在接不了（還沒排好大小）是 undefined。 */
  zone(): TodayZone | undefined;
  /** 那一塊佔主人多寬（0～1，主人的寬度含價格軸）；沒打開是 undefined。 */
  share?(): number | undefined;
  /** 改寬度：兩邊至少要多寬由主人夾住（夾過的看 share()），主人變大變小時照比例；undefined 是主人自己算。沒有這個的不能調。 */
  setShare?(share: number | undefined): void;
  /** 主人現在要不要客人接著（K 線：這個週期有沒有勾）；沒有這個的一直要。不要的時候版面把客人放回原本的位置，要了再接回來。 */
  fits?(): boolean;
  /** fits() 變了就叫（K 線：新的週期畫好的那一刻，和客人同一格換）。 */
  onFits?(listener: () => void): () => void;
  /** 使用者在不要的時候把客人拖上來：主人記成現在這樣也要（K 線：勾起這個週期）。 */
  allow?(): void;
  readonly scale: TodayScale;
}

/** 版面給主人的：把讓出來的那一塊交給版面，回傳收回的函式（面板關掉前叫；接著的客人會先關掉）。 */
export interface TodayHost<Element = object> {
  offer(slot: TodaySlot<Element>): () => void;
}
