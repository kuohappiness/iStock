// 自動群組「最近看過」（docs/tasks/watchlist-editing.md 第 5 段第 3 點）：主程式說看過一檔（DeviceData.onViewed：選了、停 2 秒以上），
// 就放到清單最前面、存進這個模組的設定（跟著人走，另一台看過的也會出現；只在伺服器上，主程式不把它存在裝置上），再交給主程式顯示。
// 自選股模組不認得這個模組。
// 兩台幾乎同時看了不同的股票時，後存的那一份算數（先存的那一檔可能不見；設定是整份換掉）：記在結果檔的已知限制。
import type { GroupContext, GroupProvider, GroupProviderFactory } from '@istock/sdk';
import { pushRecent, readRecent, RECENT_KEY } from './recent-core.ts';

const createRecent: GroupProviderFactory = (context: GroupContext): GroupProvider => {
  const read = () => readRecent(context.settings.get(RECENT_KEY));
  context.setItems(read());
  // 另一台看過、連上之後拿到設定：照新的換掉
  const offSettings = context.settings.onChange(RECENT_KEY, () => context.setItems(read()));
  const offViewed = context.data.onViewed((id) => {
    const before = read();
    const next = pushRecent(before, id);
    if (next.length === before.length && next.every((x, i) => x === before[i])) return;
    context.settings.set(RECENT_KEY, next);
    context.setItems(next);
  });
  return {
    dispose() { offSettings(); offViewed(); },
  };
};

export const groups = { recent: createRecent };
