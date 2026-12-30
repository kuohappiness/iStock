// 查過的放在記憶體：同樣的問法只問一次；伺服器換了新的一份就重問，報表在新的回來以前先留著舊的（畫面不閃），段的明細不留（段的 id 換了）。
// 一次只問一個：伺服器一條連線排得下的有限。離開這一頁整個丟掉。
import type { AnalysisAccess, AnalysisKind, AnalysisQueries, AnalysisQueryReject } from '@istock/sdk';

export interface Answer<K extends AnalysisKind> { value?: AnalysisQueries[K]['value']; /** 是不是現在這一份的。 */ fresh: boolean; error?: AnalysisQueryReject }
interface Entry { kind: AnalysisKind; ask: unknown; revision: string | null; value?: unknown; fresh: boolean; error?: AnalysisQueryReject; asking: boolean }

const KEEP: ReadonlySet<AnalysisKind> = new Set(['report', 'priceChart', 'stopLoss']);
/** 一共留幾個：一直換期間與月份時不會越積越多。這一次重畫用到的不丟（停損試算一次就要十幾份），不然會一直重問。 */
const LIMIT = 24;

export function createStore(analysis: AnalysisAccess, changed: () => void) {
  const entries = new Map<string, Entry>();
  const queue: Entry[] = [];
  let busy = false;
  /** 這一次重畫用到的。 */
  let used = new Set<Entry>();
  let disposed = false;

  const pump = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    for (let e = queue.shift(); e && !disposed; e = queue.shift()) {
      const revision = analysis.state()?.revision ?? null;
      const reply = await analysis.query(e.kind, e.ask as never);
      if (disposed) return;
      e.asking = false;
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
    }
    changed();
  });

  return {
    /** 拿現在有的；沒有或舊了就去問，回來時叫 changed。 */
    get<K extends AnalysisKind>(kind: K, asking: AnalysisQueries[K]['ask']): Answer<K> {
      const key = `${kind}|${JSON.stringify(asking)}`;
      let e = entries.get(key);
      if (e) entries.delete(key);
      else e = { kind, ask: asking, revision: null, fresh: false, asking: false };
      entries.set(key, e);
      used.add(e);
      for (const [old, x] of entries) { if (entries.size <= LIMIT) break; if (!used.has(x) && !x.asking) entries.delete(old); }
      if (!e.fresh && !e.error) ask(e);
      return { fresh: e.fresh, ...(e.value === undefined ? {} : { value: e.value as AnalysisQueries[K]['value'] }), ...(e.error ? { error: e.error } : {}) };
    },
    /** 重畫以前叫：重新記這一次用到哪幾份。 */
    begin(): void { used = new Set(); },
    /** 這一次畫的裡面，有沒有換了新的卻沒查成、還拿舊的在畫的。 */
    old(): boolean { return [...used].some((e) => e.error !== undefined && e.value !== undefined); },
    /** 再試一次：沒查成的全部重問。 */
    retry(): void { for (const e of entries.values()) delete e.error; changed(); },
    dispose(): void { disposed = true; off(); entries.clear(); used.clear(); queue.length = 0; },
  };
}
export type Store = ReturnType<typeof createStore>;
