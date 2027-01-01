// 交易分析的整頁（docs/tasks/trade-analysis.md 3.6）：上面固定的那一塊（期間、總損益、三個重點）、分頁、五格指標、一次一張圖；直的畫面（第 6 段，shape.ts）圖往下排。
// 全部重畫：帳務一天才算幾次，只有換分頁、換期間、遮住金額、換主題、改視窗大小時才畫；報價不經過這裡。
// 帳務只在記憶體：不存任何東西，不寫 log。遮上時馬上重寫（PrivacyAccess.onChange）。
import { parseColor } from '@istock/sdk';
import type { AnalysisReport, AnalysisState, InstrumentId, Page, PageContext, Rgba, Selection } from '@istock/sdk';
import { askOf, before, coarseReasons, dividendWord, LATER, notices, pct, periodsOf, periodText, plain, REASONS, shortDay, shown, toneOf, tradeRows, wordsOf } from './core.ts';
import type { Period } from './core.ts';
import { choices, focusKey, gain, h, keepFocus, link, table, term, value } from './dom.ts';
import type { Env, Fact, Picked, Tab } from './env.ts';
import { createSections, place } from './sections.ts';
import { roomOf, setTextScale, shapeOf } from './shape.ts';
import type { Shape } from './shape.ts';
import { createStore } from './store.ts';
import { TERMS } from './terms.ts';
import type { TermName } from './terms.ts';
import { createTips } from './tip.ts';
import { costs } from './views/costs.ts';
import { drawFees } from './views/fees.ts';
import { habits } from './views/habits.ts';
import { drawLong, longMetrics } from './views/long.ts';
import { profit } from './views/profit.ts';
import { risk } from './views/risk.ts';
import { DEFAULT_TRADES, openTrade, tradePage } from './views/trades.ts';
import { settle } from './views/save.ts';
import { waiting } from './views/wait.ts';
import { DEFAULT_STOP, wins } from './views/wins.ts';

const TABS: readonly Tab[] = [profit, risk, wins, habits, costs];
const SCOPES: readonly { id: Selection; title: string; term: TermName }[] = [{ id: 'all', title: '全部', term: '全部' }, { id: 'trade', title: '交易', term: '交易' }, { id: 'long', title: '長期持有', term: '長期持有' }];

/** 手機最上面一行多高，和 style.css 的 .ta-top 一樣。 */
const TOP = 44;

export function createPage(context: PageContext<HTMLElement>): Page {
  const { element, account } = context;
  const root = h('div', { class: 'ta' });
  element.append(root);
  if (!account) {
    root.append(h('p', { class: 'ta-empty' }, '這個版面拿不到帳務。'));
    return { dispose() { root.remove(); } };
  }
  const { analysis, privacy } = account;
  const words = wordsOf(privacy);
  const picked: Picked = { selection: 'all', period: undefined, tab: TABS[0]!.id, view: {}, how: true, notes: false, monthly: 'money', month: undefined, yearsBack: 0, allContributions: false, trades: DEFAULT_TRADES, episode: undefined, stop: DEFAULT_STOP, allRows: false, fees: undefined, long: undefined, saving: undefined, receiving: undefined };
  /** 現在畫著的那一份，說明卡的「你的數字」用。 */
  let current: AnalysisReport | undefined;
  let frame = 0;
  let disposed = false;
  let shape: Shape = 'wide';
  /** 使用者做了什麼、遮住金額、換主題、改大小時加一：直的畫面全部重畫。伺服器回了一份答案的不加。 */
  let epoch = 0;
  let painted = -1;
  /** 手機打開一段的明細之前捲到哪裡，回來時放回去。 */
  let listAt = 0;

  const body = h('div', { class: 'ta-body' });
  root.append(body);
  const tips = createTips(root, (name) => (current ? TERMS[name].yours?.(current) : undefined), () => shape === 'phone');
  /** 同一輪的好幾個通知只畫一次。遮住金額不走這裡：要馬上重寫。 */
  const later = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; paint(); }); };
  const all = () => { epoch++; later(); };
  const store = createStore(analysis, later);
  const sections = createSections(root, later);
  const redraw = keepFocus(root);

  const tones = (): Env['tones'] => {
    const style = getComputedStyle(root);
    const of = (name: string): Rgba => parseColor(style.getPropertyValue(name).trim()) ?? [128, 128, 128, 1];
    return { up: of('--up'), down: of('--down'), back: of('--panel'), inks: [of('--text-strong'), of('--bg')] };
  };

  function render(): void { epoch++; paint(); }
  function paint(): void {
    if (disposed) return;
    // 遮住金額、換了別的：說明與提示馬上收起來；只是伺服器回了一份，正在看的留著
    if (epoch !== painted) tips.hide();
    painted = epoch;
    shape = shapeOf(context.layout, root.clientWidth, root.clientHeight);
    root.dataset.shape = shape;
    setTextScale(Number.parseFloat(getComputedStyle(root).getPropertyValue('--fs-base')) / 13);
    try {
      redraw(() => {
        const at = root.scrollTop;
        const nodes = draw();
        place(body, nodes);
        if (root.scrollTop !== at) root.scrollTop = at;
        sections.placed(nodes);
      });
      tips.check();
      stick();
    } catch (error) {
      tips.hide();
      sections.forget();
      // 畫到一半出錯：舊的內容不能留著，正好在遮住金額時會留下沒遮的
      body.replaceChildren(message('畫不出來', '這一頁出了問題，重新整理再試一次。'));
      // 只寫錯誤的種類：訊息裡可能帶到代號，不能讓它自己跑進主控台
      console.error('交易分析畫不出來', error instanceof Error ? error.name : '');
    }
  }

  /** 手機：總損益捲上去之後，最上面那一行換成縮小的總損益。 */
  function stick(): void {
    const total = shape === 'phone' ? body.querySelector('.ta-total > strong') : null;
    root.classList.toggle('ta-stuck', !!total && !!body.querySelector('.ta-small') && total.getBoundingClientRect().bottom < root.getBoundingClientRect().top + TOP);
  }
  /** 換分頁、換範圍：已經捲到下面的，回到那一頁的開頭（分頁那一排剛好在最上面）。 */
  function toStart(): void {
    const first = body.querySelector<HTMLElement>('.ta-facts');
    const nav = body.querySelector<HTMLElement>('.ta-nav');
    if (shape !== 'wide' && first && nav) root.scrollTop = Math.min(root.scrollTop, Math.max(0, first.offsetTop - nav.offsetHeight - 16 - (shape === 'phone' ? TOP : 0)));
    stick();
  }

  function draw(): Node[] {
    const state = analysis.state();
    store.begin();
    // 沒有東西可以看的時候，手上舊的也放掉
    if (!state?.revision) { current = undefined; picked.receiving = undefined; }
    if (!state) picked.fees = undefined;
    if (state === null) return [message('還沒有交易分析', '這台伺服器沒有帳務，或還沒更新到有這個功能的版本。')];
    if (state.outdated) store.wake();
    const fees = (report?: AnalysisReport) => drawFees({ picked, command: (c) => analysis.command(c), render, state, shape, plans: report?.checks.plans });
    // 還沒算好也看得到折扣，填到一半的不會因為重算不見
    if (state.revision === null && picked.fees) return fees();
    if (state.revision === null) return [state.problem === 'database' || (state.problem && !state.computing && !state.outdated) ? message('算不出來', state.problem === 'database' ? '伺服器打不開帳務資料庫，要到伺服器那邊看。' : '伺服器算的時候出錯了，要到伺服器那邊看。') : state.computing || state.outdated ? message('正在算', '要把全部的交易算一遍，算好會自己出現。') : message('還沒有可以算的', '帳務裡還沒有買賣，或帳務和每天的收盤價還沒收齊；收齊了會自己出現。')];
    const periods = periodsOf(state);
    if (!periods.length) return [message('還沒有交易', '帳務裡還沒有任何一筆買賣。')];
    const period = picked.period !== undefined && periods.includes(picked.period) ? picked.period : periods[0]!;
    const { selection } = picked;
    const now = store.get('report', askOf(period, selection));
    if (picked.fees) { current = now.value; return fees(now.value); }
    const top = shape === 'phone' ? topRow(periods, period) : line(state, periods, period);
    if (!now.value) { current = undefined; return [top, waiting({ store }, now.error)]; }
    current = now.value;
    const year = before(period, periods);
    const earlier = year === undefined ? undefined : store.get('report', askOf(year, selection));
    const env: Env = {
      now: now.value, fresh: now.fresh, before: earlier?.value, beforeMissing: earlier && !earlier.value ? { ...(earlier.error ? { error: earlier.error } : {}) } : undefined, period, periods, picked, words,
      name: (id) => now.value!.names[id as InstrumentId] ?? id.slice(id.indexOf(':') + 1), store, command: (c) => analysis.command(c), tips, tones: tones(),
      // 內容最寬 1760（style.css）：量內容，不量整個視窗
      width: roomOf(shape, body.clientWidth), shape, tall: (n) => (shape === 'phone' ? Math.round(n * 0.76) : n), render,
      openTrade: (key) => {
        if (shape !== 'phone') { openTrade(env, key); return; }
        if (key !== undefined) listAt = root.scrollTop;
        openTrade(env, key);
        root.scrollTop = key === undefined ? listAt : 0;
        stick();
      },
    };
    // 放在最上面，全部畫完才知道有沒有哪一份是舊的
    const old = h('div', {});
    const done = (list: Node[]): Node[] => {
      const say = (text: string, ...more: Node[]) => old.append(h('p', { class: 'ta-warn', role: 'status' }, text, ...more));
      const retry = () => link('retry', '再試一次', () => store.retry());
      if (store.old()) say('沒有更新成功，看到的是舊的。', retry());
      else if (env.beforeMissing?.error) say('前一年的沒有拿到，和它比的數字先空著。', retry());
      // 存不進去的時候人已經換到別處：寫在這裡，不會沒人看到
      if (picked.saving?.failed && !list.some((n) => n instanceof Element && n.querySelector('.ta-saving'))) say(`剛才改的沒有存成功：${picked.saving.text}`);
      return list;
    };
    if (shape === 'phone' && picked.trades.open !== undefined) {
      const row = tradeRows(env.now).find((r) => r.key === picked.trades.open);
      if (row) return done([old, ...tradePage(env, row, link('trade-back', '‹', () => env.openTrade(undefined), { class: 'ta-link ta-back-mark', 'aria-label': '回到交易明細' }))]);
    }
    if (shape !== 'wide') return done(stacked(env, state, top, old));
    const notes = noticeRow(env, state);
    if (selection === 'long') {
      const whole = store.get('report', { selection: 'long' });
      const name = (id: string) => whole.value?.names[id as InstrumentId] ?? env.name(id);
      return done(only([top, old, hero(env, longMetrics(env, whole.value)), notes, nav(env), ...(whole.value ? drawLong({ ...env, name }, whole.value, facts, (parts) => how(env, parts)) : [waiting(env, whole.error)])]));
    }
    const tab = TABS.find((t) => t.id === picked.tab) ?? TABS[0]!;
    const view = tab.views.find((v) => v.id === picked.view[tab.id]) ?? tab.views[0]!;
    return done(only([
      top, old, hero(env, metrics(env)), notes, nav(env), facts(tab.facts(env)),
      h('div', { class: 'ta-sub' }, choices('圖', tab.views.map((v) => ({ id: v.id, title: v.term, term: v.term })), view.id, (id) => { picked.view[tab.id] = id; render(); }), view.right?.(env)),
      view.how && how(env, view.how(env)), h('div', { class: 'ta-view', 'data-view': view.id }, ...only(view.draw(env))),
    ]));
  }

  /** 直的畫面：一塊一塊往下排，沒變的那幾塊原封不動。 */
  function stacked(env: Env, state: AnalysisState, first: Node, old: Node): Node[] {
    const phone = shape === 'phone';
    const stamp = [epoch, env.now, env.before, env.fresh, env.beforeMissing?.error, env.beforeMissing === undefined];
    const same = (id: string, make: () => HTMLElement, ...more: unknown[]) => sections.block(store, id, [...stamp, ...more], make);
    const top = same('top', () => { if (phone) (first as HTMLElement).append(small(env)); return first as HTMLElement; }, state);
    const notes = noticeRow(env, state);
    const under = phone && same('under', () => dataLine(state), state);
    if (picked.selection === 'long') {
      const whole = store.get('report', { selection: 'long' });
      const name = (id: string) => whole.value?.names[id as InstrumentId] ?? env.name(id);
      return only([top, old, same('hero', () => hero(env, longMetrics(env, whole.value)), whole.value), under, notes, phone ? h('div', { class: 'ta-gap' }) : nav(env),
        ...(whole.value ? drawLong({ ...env, name }, whole.value, facts, (parts) => h('p', { class: 'ta-how' }, h('span', {}, ...parts))) : [waiting(env, whole.error)])]);
    }
    const tab = TABS.find((t) => t.id === picked.tab) ?? TABS[0]!;
    // 在一塊裡選了別的，只重畫那一塊
    const own = (id: string): Env => { const e: Env = { ...env, render: () => { sections.redraw(id); paint(); }, openTrade: (key) => { if (phone) env.openTrade(key); else openTrade(e, key); } }; return e; };
    return only([top, old, same('hero', () => hero(env, metrics(env))), under, notes, same('nav', () => nav(env)), same(`facts-${tab.id}`, () => facts(tab.facts(env))), ...sections.views(env, tab.views, stamp, own)]);
  }

  // ---- 上面固定的那一塊 ----

  const periodSelect = (periods: readonly Period[], period: Period): HTMLSelectElement => {
    const select = h('select', { class: 'ta-period', 'aria-label': '期間', 'data-key': 'period' }, ...periods.map((p) => h('option', { value: p, selected: p === period }, periodText(p))));
    select.addEventListener('change', () => { picked.period = select.value; picked.month = undefined; render(); });
    return select;
  };
  const pickScope = (id: Selection) => { picked.selection = id; picked.trades = { ...picked.trades, open: undefined }; settle(picked); picked.receiving = undefined; sections.forget(); render(); toStart(); };
  const scopes = () => choices('範圍', SCOPES, picked.selection, pickScope);
  /** 手機最上面一行，一直留著：範圍與期間；總損益捲上去之後，範圍換成縮小的總損益（stick）。右邊留給外殼的眼睛。 */
  const topRow = (periods: readonly Period[], period: Period): HTMLElement => h('div', { class: 'ta-top' }, scopes(), periodSelect(periods, period));
  const small = ({ now }: Env): Node => {
    const { pnl } = now.report.totals;
    return h('div', { class: 'ta-small', 'aria-hidden': 'true' }, h('strong', {}, gain(pnl, words.gain(pnl), words.masked())), h('span', {}, SCOPES.find((x) => x.id === picked.selection)!.title));
  };

  function line(state: AnalysisState, periods: readonly Period[], period: Period): Node {
    return h('div', { class: 'ta-line' }, periodSelect(periods, period), ...dataWords(state));
  }
  /** 手機的這一行在總損益下面。 */
  const dataLine = (state: AnalysisState): HTMLElement => h('div', { class: 'ta-line' }, ...dataWords(state));
  function dataWords(state: AnalysisState): (Node | false)[] {
    const { through, dividendsThrough: paid } = state;
    const late = through !== null && (paid === null || paid < through);
    return [h('span', {}, `資料到 ${shortDay(through!)} 收盤`),
      h('span', { class: late ? 'ta-warn' : undefined }, paid === null ? '還沒有股利的資料' : late ? `股利只更新到 ${shortDay(paid)}` : `股利更新到 ${shortDay(paid)}`),
      (state.computing || !!state.outdated) && h('span', { role: 'status' }, '正在重算…'), link('fees', '手續費折扣', () => { picked.fees = {}; settle(picked); picked.receiving = undefined; render(); if (shape !== 'wide') root.scrollTop = 0; focusKey(root, 'fees-back'); })];
  }
  const metrics = ({ now }: Env): Fact[] => {
    const r = now.report;
    if (picked.selection === 'trade') {
      const e = r.episodes.stats;
      const of = (x: typeof e.winRate, text: (n: number) => string) => { const v = shown(x, text, '', 'episodes'); return { value: value(v), note: v.note }; };
      return [{ term: '勝率', ...of(e.winRate, (n) => `${Math.round(n * 100)}%`) }, { term: '盈虧比', ...of(e.payoff, plain) }, { term: '獲利因子', ...of(e.profitFactor, plain) }];
    }
    const total = shown(r.returns.total, pct);
    const fall = shown(r.drawdown.max, (n) => pct(-n));
    const sharpe = shown(r.returns.sharpe, plain);
    return [
      { term: '時間加權報酬率', value: value(total, toneOf(r.returns.total.value)), note: total.note }, { term: '最大回撤', value: value(fall, r.drawdown.max.value ? 'down' : ''), note: fall.note },
      { term: '夏普值', value: value(sharpe), note: sharpe.note },
    ];
  };
  function hero({ now, period }: Env, three: Fact[]): HTMLElement {
    const t = now.report.totals;
    const masked = words.masked();
    const part = (name: TermName, n: number, extra?: Node) => h('span', {}, term(name), ' ', h('span', { class: masked ? 'ta-masked' : undefined }, words.gain(n)), extra);
    const parts = [part('已實現', t.realized), part('未實現變動', t.unrealized), part('現金股利', t.dividends, t.dividends ? h('em', {}, term(dividendWord(now))) : undefined), ...(t.refunds ? [part('退還股款', t.refunds)] : []), ...(t.coarse.pnl ? [h('span', {}, '沒算進曲線的 ', h('span', { class: masked ? 'ta-masked' : undefined }, words.gain(t.coarse.pnl)))] : [])];
    return h('section', { class: 'ta-hero' },
      h('div', { class: 'ta-total' },
        h('span', {}, picked.selection === 'all' ? '' : `${picked.selection === 'long' ? '長期持有' : '交易'}　`, term('總損益'), `　${periodText(period)}`),
        h('strong', {}, gain(t.pnl, words.gain(t.pnl), masked)),
        h('div', { class: 'ta-parts' }, ...parts.flatMap((p, i) => (i ? [h('i', {}, '＋'), p] : [p])))),
      ...three.map((m) => h('div', { class: 'ta-metric' }, term(m.term), m.value, m.note ? h('small', {}, m.note) : undefined)));
  }
  /** 有沒有算不進去、對不起來的：正常時不佔位置。 */
  function noticeRow(env: Env, state: AnalysisState): Node | undefined {
    const list = notices(env.now, state, words.money);
    if (!list.length) return undefined;
    const why = coarseReasons(env.now.report.totals.coarse.items);
    const items = why.flatMap(({ reason }) => env.now.report.totals.coarse.items.filter((x) => x.reason === reason));
    return h('div', { class: 'ta-notices' },
      h('div', { class: 'ta-notice-line' }, ...list.map((n) => (n.id === 'coarse'
        ? link('coarse', `${n.text} ${picked.notes ? '▴' : '▾'}`, () => { picked.notes = !picked.notes; render(); }, { class: 'ta-link ta-warn', 'aria-expanded': String(picked.notes) })
        : h('span', { class: n.warn ? 'ta-warn' : undefined, 'data-notice': n.id }, n.text)))),
      ...(picked.notes && items.length ? [
        h('ul', { class: 'ta-why' }, ...why.map(({ reason, count }) => h('li', {}, h('b', {}, REASONS[reason]), `　${count} 筆。${LATER[reason]}`))),
        h('p', { class: 'ta-unit' }, `這幾筆都不用你做什麼。有寫數字的，用的是券商給的損益，已經算在總損益裡${items.some((x) => x.pnl === null) ? '；寫「還不知道」的，到這段期間的最後一天還沒賣（融券是還沒買回），或不知道是哪天買的，總損益不含它' : ''}。`),
        table(['哪一檔', '原因', '損益'], items.map((x) => [env.name(x.instrument), REASONS[x.reason], x.pnl === null ? h('span', { class: 'ta-none' }, '還不知道') : gain(x.pnl, words.gain(x.pnl), words.masked())]), 'ta-coarse')] : []));
  }
  function nav(env: Env): HTMLElement {
    const go = (id: string) => { if (shape !== 'wide' && picked.tab !== id) sections.forget(); picked.tab = id; env.render(); toStart(); };
    return h('nav', { class: 'ta-nav', 'aria-label': '交易分析' },
      ...(picked.selection === 'long' ? [] : TABS.map((t) => link(`tab-${t.id}`, t.title, () => go(t.id), { class: 'ta-tab', 'aria-current': picked.tab === t.id ? 'page' : undefined }))),
      ...(shape === 'phone' ? [] : [scopes()]));
  }
  const facts = (list: Fact[]): HTMLElement => h('div', { class: 'ta-facts' }, ...list.map((f) => h('div', {}, term(f.term), f.value, h('small', {}, f.note ?? ''))));
  /** 圖上面那一行「怎麼看」：可以收起來，收了整頁都收。 */
  function how(env: Env, parts: (Node | string)[]): Node {
    const mark = link('how', '?', () => { picked.how = !picked.how; env.render(); }, { class: 'ta-q', 'aria-expanded': String(picked.how), 'aria-label': picked.how ? '收起怎麼看' : '怎麼看這張圖' });
    return h('div', { class: 'ta-how' }, mark, picked.how ? h('span', {}, ...parts) : undefined);
  }

  // ---- 什麼時候重畫 ----

  const offPrivacy = privacy.onChange(render);
  const theme = new MutationObserver(all);
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] });
  let width = 0;
  // 高度也看：iPad 轉方向時寬度可能一樣（分割畫面）
  const size = new ResizeObserver(() => { if (Math.abs(root.clientWidth - width) > 1 || shapeOf(context.layout, root.clientWidth, root.clientHeight) !== shape) { width = root.clientWidth; all(); } });
  size.observe(root);
  root.addEventListener('scroll', stick, { passive: true });
  const page: Page = {
    dispose() {
      disposed = true;
      cancelAnimationFrame(frame);
      offPrivacy();
      theme.disconnect();
      size.disconnect();
      root.removeEventListener('scroll', stick);
      sections.dispose();
      store.dispose();
      tips.dispose();
      root.remove();
      current = undefined;
    },
  };
  render();
  width = root.clientWidth;
  return page;
}
const only = (list: readonly (Node | undefined | false)[]): Node[] => list.filter((x): x is Node => !!x);
const message = (title: string, text: string): Node => h('div', { class: 'ta-message', role: 'status' }, h('strong', {}, title), h('span', {}, text));
