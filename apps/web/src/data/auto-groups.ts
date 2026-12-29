// 自動群組（docs/tasks/watchlist-editing.md 第 5 段）：模組在說明書寫 provides.groups 與 group:<id>，主程式開 App 時就建好提供者，
// 提供者用 setItems 換掉內容；自選股模組從 WatchlistAccess.autoGroups() 拿來顯示，不認得是哪個模組、內容從哪裡來（WL-5-3）。
// - 唯讀：id 是 auto:<模組>/<群組>（伺服器的群組 id 只有英數與 _ -，不會撞到，誤送到伺服器也會被擋）；資料中心的 add、remove 這些指令看到就不送。
// - 照說明書的順序排；建好了才列（載入失敗、建立丟錯的只少那一組，其他照常）。
// - 提供者給的內容不信任：不是字串、格式不對的代碼略過，重複的只留第一個，最多 500 檔（一個群組的上限）。
// - private 的（例如庫存，docs/tasks/accounting.md 第 3 段）：views() 只給名稱，不給裡面有哪幾檔；要訂的行情由主程式從 full() 拿，
//   full() 不交給任何模組。
import { isValidInstrument } from '@istock/sdk';
import type { GroupContext, GroupProvider, GroupProviderFactory, InstrumentId, WatchlistGroupView } from '@istock/sdk';

/** 一個自動群組最多幾檔（和一般群組的上限一樣）。 */
export const AUTO_GROUP_MAX = 500;
const PREFIX = 'auto:';

export const autoGroupId = (module: string, id: string): string => `${PREFIX}${module}/${id}`;
export const isAutoGroupId = (id: string | undefined): boolean => id !== undefined && id.startsWith(PREFIX);

export interface AutoGroupType { id: string; title: string; module: string; /** 選到這一組時由提供的模組自己的這個面板畫。 */ panel?: string; /** 不讓別的模組知道裡面有哪幾檔。 */ private?: boolean }

/** 提供者給的清單整理成要顯示的：格式不對的略過、重複的只留第一個、最多 500 檔。 */
export function cleanItems(items: unknown): InstrumentId[] {
  if (!Array.isArray(items)) return [];
  const out: InstrumentId[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (out.length >= AUTO_GROUP_MAX) break;
    // 和伺服器認得的格式一樣（@istock/model），伺服器會擋的不顯示（獨立查核第 1 輪 8）
    if (!isValidInstrument(item) || seen.has(item)) continue;
    seen.add(item);
    out.push(item as InstrumentId);
  }
  return out;
}

interface Entry { type: AutoGroupType; index: number; shown: boolean; items: InstrumentId[]; provider?: GroupProvider; disposed: boolean }

export class AutoGroups {
  readonly #onChange: () => void;
  #entries: Entry[] = [];
  #views: WatchlistGroupView[] = [];
  #full: { id: string; items: readonly InstrumentId[]; private: boolean }[] = [];
  #disposed = false;

  constructor(onChange: () => void) { this.#onChange = onChange; }

  /** 建好了、現在要出現的自動群組（照說明書的順序）：給模組看的，private 的 items 是空的。 */
  views(): readonly WatchlistGroupView[] { return this.#views; }

  /** 同一份，連 private 的裡面有哪幾檔：只給主程式（訂行情、換上一檔下一檔），不交給模組。 */
  full(): readonly { id: string; items: readonly InstrumentId[]; private: boolean }[] { return this.#full; }

  has(groupId: string | undefined): boolean { return groupId !== undefined && this.#views.some((g) => g.id === groupId); }

  /**
   * 建好每一個提供者（開 App 時一次）。context 給這個模組的資料與設定；載入或建立失敗的寫進主控台、略過那一組。
   * 全部試過之後才回來（測試等這個）。
   */
  async start(types: readonly AutoGroupType[], load: (type: AutoGroupType) => Promise<GroupProviderFactory>, context: (module: string) => Omit<GroupContext, 'setItems' | 'setShown'>): Promise<void> {
    await Promise.all(types.map(async (type, index) => {
      let factory: GroupProviderFactory;
      try { factory = await load(type); } catch (error) { console.error('自動群組載入失敗', type.module, type.id, error); return; }
      if (this.#disposed) return;
      const entry: Entry = { type, index, shown: true, items: [], disposed: false };
      // 建立時（factory 還沒回來）就叫 setItems 的也收，但先不顯示：建立成功才放進清單，建立丟錯的群組不會閃一下（獨立查核第 1 輪 10）
      let ready = false;
      try {
        entry.provider = factory({
          ...context(type.module),
          setItems: (items) => {
            if (entry.disposed) return;
            const next = cleanItems(items);
            if (next.length === entry.items.length && next.every((x, i) => x === entry.items[i])) return;
            entry.items = next;
            if (ready) this.#publish();
          },
          setShown: (shown) => {
            if (entry.disposed || entry.shown === shown) return;
            entry.shown = shown;
            if (ready) this.#publish();
          },
        });
      } catch (error) {
        console.error('自動群組建立失敗', type.module, type.id, error);
        entry.disposed = true;
        return;
      }
      if (this.#disposed) { entry.disposed = true; try { entry.provider.dispose(); } catch { /* 收不掉也不管：已經不顯示 */ } return; }
      ready = true;
      this.#entries.push(entry);
      this.#entries.sort((a, b) => a.index - b.index);
      this.#publish();
    }));
  }

  #publish(): void {
    const shown = this.#entries.filter((e) => e.shown);
    this.#full = shown.map((e) => ({ id: autoGroupId(e.type.module, e.type.id), items: e.items, private: e.type.private === true }));
    this.#views = shown.map((e) => ({
      id: autoGroupId(e.type.module, e.type.id), name: e.type.title, revision: 0, live: 'auto', items: e.type.private ? [] : e.items, auto: e.type.module,
      ...(e.type.panel ? { panel: e.type.panel } : {}), ...(e.type.private ? { private: true } : {}),
    }));
    try { this.#onChange(); } catch (error) { console.error('自動群組的通知丟錯', error); }
  }

  dispose(): void {
    this.#disposed = true;
    for (const e of this.#entries) {
      e.disposed = true;
      try { e.provider?.dispose(); } catch (error) { console.error('自動群組收不掉', error); }
    }
    this.#entries = [];
    this.#views = [];
    this.#full = [];
  }
}
