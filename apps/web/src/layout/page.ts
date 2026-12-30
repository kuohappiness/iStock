// 整頁（交易分析第 4 段，docs/tasks/trade-analysis.md 3.1）：模組在說明書寫 provides.pages，網址 #/page/<id> 時放進主畫面；離開就關掉。
// 看盤那一頁不動：外殼只是把它藏起來，訂閱與畫面都留著，切回來不用重新載入。
import type { PageContext } from '@istock/sdk';
import type { AccountHub } from '../data/account.ts';
import { showLoadError } from '../load-error.ts';
import { loadPage } from '../modules.ts';
import type { PageType } from '../modules.ts';

export type PageDeps = Omit<PageContext<HTMLElement>, 'element' | 'account' | 'settings'> & Pick<AccountHub, 'accountFor'> & { settingsFor: (module: string) => PageContext['settings'] };

export function mountPage(element: HTMLElement, type: PageType, { accountFor, settingsFor, ...deps }: PageDeps, load = loadPage): { dispose(): void } {
  let page: { dispose(): void } | undefined;
  let disposed = false;
  const failed = (kind: 'load' | 'start') => (error: unknown) => {
    // 只寫錯誤的種類：這一頁可能有帳務，訊息裡可能帶到內容
    console.error('整頁打不開', type.module, type.id, error instanceof Error ? error.name : '');
    if (!disposed) showLoadError(element, kind, type.title);
  };
  load(type).then((factory) => {
    if (disposed) return;
    const account = accountFor(type.module);
    try { page = factory({ ...deps, settings: settingsFor(type.module), ...(account ? { account } : {}), element }); } catch (error) { failed('start')(error); }
  }, failed('load'));
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      try { page?.dispose(); } catch (error) { console.error('整頁收不掉', type.id, error instanceof Error ? error.name : ''); }
      element.replaceChildren();
    },
  };
}
