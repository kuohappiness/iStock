// 直的畫面（手機、iPad 直放）：一頁的圖一張接一張往下排。看得到的（和下面一點點）才畫，其他的先留位置；
// 伺服器回一份答案時，只重畫用到那一份的那幾塊，其他的原封不動（拉到一半的拉桿不會斷掉、打開的選單不會收掉，圖也不會一直重畫）。
import { h, term } from './dom.ts';
import type { Env, View } from './env.ts';
import type { Store, Used } from './store.ts';

interface Block { node: HTMLElement; used: Used; stamp: readonly unknown[] }
/** 還沒畫的那一塊先佔多高；大約是一張圖。 */
const GUESS = 320;

export function createSections(root: HTMLElement, more: () => void) {
  const blocks = new Map<string, Block>();
  /** 捲到附近過的：之後一直畫著。 */
  const seen = new Set<string>();
  const stale = new Set<string>();
  const watch = new IntersectionObserver((list) => {
    // 一次只畫最上面的那一塊：還沒畫的佔得比較矮，後面的會以為自己也看得到。畫好之後重新看一次（placed），真的看得到的再接著畫
    const first = list.filter((e) => e.isIntersecting && !seen.has((e.target as HTMLElement).dataset.section!)).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
    if (first) { seen.add((first.target as HTMLElement).dataset.section!); more(); }
  }, { root, rootMargin: '500px 0px' });

  /** 同一塊：stamp 每一個都一樣、用到的那幾份沒變，就留著原來的。 */
  function block(store: Store, id: string, stamp: readonly unknown[], draw: () => HTMLElement): HTMLElement {
    const old = blocks.get(id);
    if (old && !stale.has(id) && old.stamp.length === stamp.length && old.stamp.every((x, i) => x === stamp[i]) && store.keep(old.used)) return old.node;
    const { result, used } = store.track(draw);
    // 正在拿的時候先保持原來的高度（第一次就是先佔的那麼高）：下面的不要跳上來又跳下去
    const tall = old?.node.offsetHeight || GUESS;
    if (result.querySelector('.ta-empty[role="status"]')) result.style.minHeight = `${tall}px`;
    stale.delete(id);
    blocks.set(id, { node: result, used, stamp });
    return result;
  }
  return {
    block,
    /** 只有這一塊要重畫（在這一塊裡選了別的）。 */
    redraw(id: string): void { stale.add(id); },
    views(env: Env, views: readonly View[], stamp: readonly unknown[], envOf: (id: string) => Env): HTMLElement[] {
      seen.add(views[0]!.id);
      return views.map((v) => {
        if (!seen.has(v.id)) return h('section', { class: 'ta-section', 'data-section': v.id, style: `min-height:${GUESS}px` }, h('div', { class: 'ta-head' }, h('h2', {}, term(v.term))));
        const mine = envOf(v.id);
        return block(env.store, v.id, stamp, () => h('section', { class: 'ta-section', 'data-section': v.id },
          h('div', { class: 'ta-head' }, h('h2', {}, term(v.term)), v.right?.(mine)), v.how && h('p', { class: 'ta-how' }, h('span', {}, ...v.how(mine))),
          h('div', { class: 'ta-view', 'data-view': v.id }, ...v.draw(mine))));
      });
    },
    /** 放進畫面之後叫：還沒畫的，捲到附近才畫。 */
    placed(nodes: readonly Node[]): void {
      watch.disconnect();
      for (const n of nodes) if (n instanceof HTMLElement && n.dataset.section !== undefined && !seen.has(n.dataset.section)) watch.observe(n);
    },
    /** 換了一頁、換了範圍：從最上面看起，下面的重新等捲到再畫。 */
    forget(): void { seen.clear(); blocks.clear(); stale.clear(); },
    dispose(): void { watch.disconnect(); blocks.clear(); },
  };
}

/** 換成這幾個子元素；留著的那幾個不從畫面拿下來。 */
export function place(box: HTMLElement, nodes: readonly Node[]): void {
  const keep = new Set(nodes);
  for (const c of [...box.childNodes]) if (!keep.has(c)) c.remove();
  nodes.forEach((n, i) => { if (box.childNodes[i] !== n) box.insertBefore(n, box.childNodes[i] ?? null); });
}
