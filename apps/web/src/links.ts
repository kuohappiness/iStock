// 連動群組（藍圖原則 7）：同一個群組的面板一起換成同一檔。💡 兩個群組 A、B；選的那一檔存在裝置上。
// 換股票時：先開始一筆效能紀錄（輸入的時間），再通知群組裡的面板，最後告訴資料中心現在在看哪幾檔（viewing 的訂閱）。
import type { InstrumentId, Panel, SwitchInput } from '@istock/sdk';

export const LINK_GROUPS = ['A', 'B'] as const;
export type LinkGroup = (typeof LINK_GROUPS)[number];
const KEY = 'istock.links';

export class Links {
  readonly #current: Record<string, InstrumentId | undefined>;
  readonly #panels = new Map<string, Set<Panel>>();
  readonly #onViewing: (ids: InstrumentId[]) => void;
  readonly #onBegin: (instrument: InstrumentId, input: SwitchInput) => void;
  readonly #listeners = new Set<(group: string, instrument: InstrumentId, input: SwitchInput | null) => void>();
  /** 固定看一檔的面板（面板 → 那一檔）。 */
  readonly #held = new Map<string, InstrumentId>();

  constructor(options: { onViewing(ids: InstrumentId[]): void; onBegin(instrument: InstrumentId, input: SwitchInput): void }) {
    this.#onViewing = options.onViewing;
    this.#onBegin = options.onBegin;
    let stored: Record<string, InstrumentId | undefined> = {};
    try { stored = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, InstrumentId>; } catch { /* 用空的 */ }
    this.#current = stored;
  }

  current(group: string): InstrumentId | undefined { return this.#current[group]; }

  /** 有人選了某一檔（手機的版面用：點了自選股就滑到個股頁）。 */
  onSelect(fn: (group: string, instrument: InstrumentId, input: SwitchInput | null) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  /** 群組還沒選過時用的第一檔（自選股的第一檔）。 */
  ensure(group: string, fallback: InstrumentId | undefined): void {
    if (this.#current[group] === undefined && fallback !== undefined) this.select(group, fallback, null);
  }

  attach(group: string, panel: Panel): () => void {
    let set = this.#panels.get(group);
    if (!set) { set = new Set(); this.#panels.set(group, set); }
    set.add(panel);
    const id = this.#current[group];
    // 換成群組選的那一檔時丟錯：不留在群組裡（呼叫的人會寫出錯誤），之後換股票才不會每次都在它這裡斷掉。
    if (id !== undefined) try { panel.setInstrument(id); } catch (error) { set.delete(panel); throw error; }
    this.#publish();
    return () => { set.delete(panel); this.#publish(); };
  }

  select(group: string, instrument: InstrumentId, input: SwitchInput | null): void {
    for (const fn of this.#listeners) fn(group, instrument, input);
    if (this.#current[group] === instrument) return;
    if (input) this.#onBegin(instrument, input);
    this.#current[group] = instrument;
    try { localStorage.setItem(KEY, JSON.stringify(this.#current)); } catch { /* 存不了也照常 */ }
    for (const panel of this.#panels.get(group) ?? []) {
      // 一個面板丟錯，同一群組其他的面板照樣換。
      try { panel.setInstrument(instrument); } catch (error) { console.error('面板換不了股票', error); }
    }
    this.#publish();
  }

  /**
   * 不跟著群組、固定看一檔的面板（PanelContext.fixed，電腦版第 5 段）：owner 是那個面板，固定的那一檔也算正在看的；
   * undefined 拿掉（改回跟著群組、面板關掉）。
   */
  hold(owner: string, instrument: InstrumentId | undefined): void {
    if (this.#held.get(owner) === instrument) return;
    if (instrument === undefined) this.#held.delete(owner);
    else this.#held.set(owner, instrument);
    this.#publish();
  }

  /** 正在換的那一下（效能紀錄）：固定的面板換股時也記（和群組換股一樣）。 */
  begin(instrument: InstrumentId, input: SwitchInput): void { this.#onBegin(instrument, input); }

  /** 有面板掛著的群組選的那幾檔，加上固定看的那幾檔，就是正在看的（viewing）。 */
  #publish(): void {
    const ids = [...this.#panels.entries()].filter(([, set]) => set.size > 0).flatMap(([group]) => (this.#current[group] ? [this.#current[group]!] : []));
    this.#onViewing([...ids, ...this.#held.values()]);
  }
}
