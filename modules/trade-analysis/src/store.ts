// 查過的放在記憶體：同樣的問法只問一次；伺服器換了新的一份就重問，報表在新的回來以前先留著舊的（畫面不閃），段的明細不留（段的 id 換了）。
// 一次只問一個：伺服器一條連線排得下的有限。離開這一頁整個丟掉。
import type { AnalysisAccess, AnalysisKind, AnalysisQueries, AnalysisQueryReject } from '@istock/sdk';

/** 畫一塊時用到哪幾份、那時是第幾版。 */
export type Used = readonly { entry: object; version: number }[];
export interface Answer<K extends AnalysisKind> { value?: AnalysisQueries[K]['value']; /** 是不是現在這一份的。 */ fresh: boolean; error?: AnalysisQueryReject }
interface Entry { /** 內容、新舊、沒查成的原因，任何一個變了就加一。 */ version: number; key: string; kind: AnalysisKind; ask: unknown; revision: string | null; value?: unknown; fresh: boolean; error?: AnalysisQueryReject; asking: boolean }

const KEEP: ReadonlySet<AnalysisKind> = new Set(['report', 'priceChart', 'stopLoss']);
/** 一共留幾個：一直換期間與月份時不會越積越多。剛畫過的不丟（停損試算一次就要十幾份），不然會一直重問。 */
const LIMIT = 24;

export function createStore(analysis: AnalysisAccess, changed: () => void) {
  const entries = new Map<string, Entry>();
  const queue: Entry[] = [];
  let busy = false;
  /** 這一次重畫用到的。 */
  let used = new Set<Entry>();
  let disposed = false;
  let waking = false;
  let tracking: Set<Entry> | undefined;
  const live = (e: Entry): boolean => entries.get(e.key) === e;

  const pump = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    for (let e = queue.shift(); e && !disposed; e = queue.shift()) {
      // 排隊的時候已經換到別處、或換了新的一份（段的 id 不能再用）：不問了，要用的時候 get 會再排
      if (!used.has(e) || !live(e)) { e.asking = false; continue; }
      const revision = analysis.state()?.revision ?? null;
      const reply = await analysis.query(e.kind, e.ask as never);
      if (disposed) return;
      e.asking = false;
      e.version++;
      const now = analysis.state()?.revision ?? null;
      if (reply.ok) { e.value = reply.value; e.fresh = revision === now; e.revision = revision; delete e.error; }
      // 等的時候換了新的一份：不算沒查成，changed 之後 get 會再問
      else if (revision === now) e.error = reply.code;
      changed();
    }
    busy = false;
  };
  const ask = (e: Entry) => {
    if (e.asking) return;
    e.asking = true;
    queue.push(e);
    void pump();
  };
  const off = analysis.onChange(() => {
    const state = analysis.state();
    if (state === null || state.revision === null) entries.clear();
    else for (const [key, e] of entries) {
      if (e.revision === state.revision && !e.error) continue;
      if (e.revision !== state.revision && !KEEP.has(e.kind)) { entries.delete(key); continue; }
      e.fresh = false;
      delete e.error;
      e.revision = null;
      e.version++;
    }
    changed();
  });

  return {
    /** 拿現在有的；沒有或舊了就去問，回來時叫 changed。 */
    get<K extends AnalysisKind>(kind: K, asking: AnalysisQueries[K]['ask']): Answer<K> {
      const key = `${kind}|${JSON.stringify(asking)}`;
      let e = entries.get(key);
      if (e) entries.delete(key);
      else e = { version: 0, key, kind, ask: asking, revision: null, fresh: false, asking: false };
      entries.set(key, e);
      used.add(e);
      tracking?.add(e);
      if (!e.fresh && !e.error) ask(e);
      return { fresh: e.fresh, ...(e.value === undefined ? {} : { value: e.value as AnalysisQueries[K]['value'] }), ...(e.error ? { error: e.error } : {}) };
    },
    /** 伺服器有新的還沒算：叫它算，算好會換 revision。只有看得到這一頁時才叫得到（畫面藏起來時不重畫）。 */
    wake(): void {
      if (waking) return;
      waking = true;
      const before = analysis.state();
      // 等的時候算完、又有更新的：那時畫的沒有叫到，再畫一次。狀態沒有動過的（沒送出去、伺服器忙）不再畫，不然會一直繞
      void analysis.query('report', { selection: 'all' }).then(() => { waking = false; const now = analysis.state(); if (!disposed && now !== before && now?.outdated) changed(); });
    },
    /** 重畫以前叫：上一次沒用到的，多的丟掉；重新記這一次用到哪幾份。 */
    begin(): void {
      for (const [key, e] of entries) { if (entries.size <= LIMIT) break; if (!used.has(e) && !e.asking) entries.delete(key); }
      used = new Set();
    },
    /** 畫一塊，記下它用到哪幾份。 */
    track<T>(draw: () => T): { result: T; used: Used } {
      const mine = tracking = new Set<Entry>();
      try { const result = draw(); return { result, used: [...mine].map((entry) => ({ entry, version: entry.version })) }; } finally { tracking = undefined; }
    },
    /** 那幾份都沒變：這一塊不用重畫，當作這一次也用到了；有變的回 false。 */
    keep(list: Used): boolean {
      const mine = list as readonly { entry: Entry; version: number }[];
      if (!mine.every(({ entry, version }) => live(entry) && entry.version === version)) return false;
      for (const { entry } of mine) { entries.delete(entry.key); entries.set(entry.key, entry); used.add(entry); }
      return true;
    },
    /** 這一次畫的裡面，有沒有換了新的卻沒查成、還拿舊的在畫的。 */
    old(): boolean { return [...used].some((e) => e.error !== undefined && e.value !== undefined); },
    /** 再試一次：沒查成的全部重問。 */
    retry(): void { for (const e of entries.values()) if (e.error) { delete e.error; e.version++; } changed(); },
    dispose(): void { disposed = true; off(); entries.clear(); used.clear(); queue.length = 0; },
  };
}
export type Store = ReturnType<typeof createStore>;
