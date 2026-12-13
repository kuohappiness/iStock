// 自動群組「最近看過」（docs/tasks/watchlist-editing.md 第 5 段第 3 點）：主程式說看過一檔（DeviceData.onViewed：選了、停 2 秒以上），
// 就放到清單最前面、存進這個模組的設定（跟著人走，另一台看過的也會出現；只在伺服器上，主程式不把它存在裝置上），再交給主程式顯示。
// 自選股模組不認得這個模組。
// 兩台幾乎同時看了不同的股票時，後存的那一份算數（先存的那一檔可能不見；設定是整份換掉）：記在結果檔的已知限制。
import type { GroupContext, GroupProvider, GroupProviderFactory, InstrumentId } from '@istock/sdk';
import { pushRecent, readRecent, RECENT_KEY } from './recent-core.ts';

const same = (a: readonly InstrumentId[], b: readonly InstrumentId[]) => a.length === b.length && a.every((x, i) => x === b[i]);

const createRecent: GroupProviderFactory = (context: GroupContext): GroupProvider => {
  const read = () => readRecent(context.settings.get(RECENT_KEY));
  // 伺服器上的清單拿到之前（離線、慢慢連上）看過的先記在這裡、不存：設定只在伺服器上，這時讀到的是空的，
  // 拿空的加一檔去存會把伺服器上的整份蓋掉（獨立查核第 3 輪 2）。拿到之後併進去再存。
  let synced = !context.settings.loaded;
  let early: InstrumentId[] = [];
  const merged = () => { let list = read(); for (const id of [...early].reverse()) list = pushRecent(list, id); return list; };
  let disposed = false;
  context.setItems(merged());
  // 另一台看過、連上之後拿到設定：照新的換掉
  const offSettings = context.settings.onChange(RECENT_KEY, () => context.setItems(merged()));
  void context.settings.loaded?.().then(() => {
    if (disposed) return;
    synced = true;
    const before = read();
    const next = merged();
    early = [];
    if (!same(next, before)) context.settings.set(RECENT_KEY, next);
    context.setItems(next);
  });
  const offViewed = context.data.onViewed((id) => {
    if (!synced) { early = pushRecent(early, id); context.setItems(merged()); return; }
    const before = read();
    const next = pushRecent(before, id);
    if (same(next, before)) return;
    context.settings.set(RECENT_KEY, next);
    context.setItems(next);
  });
  return {
    dispose() { disposed = true; offSettings(); offViewed(); },
  };
};

export const groups = { recent: createRecent };
