// 庫存（docs/tasks/accounting.md 第 3 段 3b）：自選股的自動群組「庫存」、它自己的面板、個股頁那一行。
// 拿得到帳務的只有這個模組（說明書的 account.read）；群組是 private，自選股只知道名稱，不知道裡面有哪幾檔。
// 這個檔在 Node 也要載得了：最上層不碰 DOM。
import type { GroupContext, GroupProvider, GroupProviderFactory, PanelFactory, WidgetFactory } from '@istock/sdk';
import { instrumentsOf } from './core.ts';
import { createHoldingsPanel } from './panel.ts';
import { createHoldingWidget } from './widget.ts';

/** 這台伺服器沒有帳務（沒有資料、也沒設定帳務金鑰）時不出現這一組；有的話把畫面上的順序交給主程式（訂行情、換上一檔下一檔）。 */
const createGroup: GroupProviderFactory = (context: GroupContext): GroupProvider => {
  const { account } = context;
  let shown = '';
  const update = () => {
    const view = account?.view() ?? null;
    context.setShown(view !== null);
    const ids = instrumentsOf(view);
    const key = ids.join();
    if (key === shown) return;
    shown = key;
    context.setItems(ids);
  };
  update();
  const off = account?.onChange(update);
  return { dispose() { off?.(); } };
};

export const groups = { holdings: createGroup };
export const panels: Record<string, PanelFactory<HTMLElement>> = { holdings: createHoldingsPanel };
export const widgets: Record<string, WidgetFactory<HTMLElement>> = { holding: createHoldingWidget };
