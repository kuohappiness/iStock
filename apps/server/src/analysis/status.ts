// istock-admin analysis-status 印什麼（docs/tasks/trade-analysis.md 第 3 段）：算不算得出來、哪些要確認、是哪一種原因。
// 只有個數、日期與原因：沒有代號、股數、金額、帳戶的代稱（AC-T-11）。
import type { TradingFacts } from '@istock/accounting';
import { isChecked } from '@istock/trade-analysis';
import type { Analysis, Reason } from '@istock/trade-analysis';

export interface AnalysisStatus {
  /** noAccounts 還沒有證券帳戶的帳務；empty 沒有交易也沒有庫存；notYet 還沒有一天是帳務和行情都齊的；ok 算好了。 */
  state: 'noAccounts' | 'empty' | 'notYet' | 'ok';
  /** 日 K、公司行動、股利、帳務各更新到哪一天；沒有的是 null。 */
  sources: { prices: string | null; actions: string | null; /** 每股股利、換發率。 */ dividends: string | null; /** 帳務的庫存、已實現各查到哪一天：每個帳戶都有的。 */ positions?: string | null; realized?: string | null };
  through?: string;
  since?: string;
  counts?: { realized: number; openLots: number; instruments: number; closed: number; open: number };
  /** 算不出每天部位的，照原因：幾段、幾筆還沒賣的、幾檔、最早和最晚哪一年結束或還抱著。 */
  coarse?: { reason: Reason; items: number; unknown: number; instruments: number; from?: string; to?: string }[];
  checks?: { /** 買進價、平倉價和那天的最高最低比：各幾批、差一點、差兩倍以上、比不了的。 */ prices: Analysis['checks']['prices']; quantity: number; jumps: number; unsplit: number; /** 拆不出來的各是哪一種。 */ unsplitBy: Analysis['checks']['unsplitBy']; /** 抱過除息的融資平倉，損益有沒有含股利各幾筆。 */ included: Analysis['checks']['included']; /** 抱著的期間遇到除權配股、現金增資、換股數的各幾筆。 */ crossed: Analysis['checks']['crossed']; unmatchedReceived: number; /** 每天加起來和總數一樣。 */ totals: boolean; /** 填的折扣各有幾份：券商給的還沒打折、已經打過折、分不出來。 */ plans: { list: number; net: number; unknown: number }; suggestLong: number };
  /** 花了幾秒（readSeconds 是其中打開帳務、整理、讀出來的）、伺服器的記憶體最多多了幾 MB、這段時間主執行緒最久停頓幾毫秒。 */
  cost?: { seconds: number; readSeconds: number; memoryMB: number; pauseMs: number };
}

/** 帳務查到哪一天：好幾個帳戶取最早的；有一個還沒查過就沒有。 */
export function booksThrough(facts: TradingFacts): { positions: string | null; realized: string | null } {
  const of = (what: 'positions' | 'realized') => {
    const last = new Map<string, string>();
    for (const c of facts.covered) if (c.what === what && isChecked(c) && c.day > (last.get(c.account) ?? '')) last.set(c.account, c.day);
    return last.size && last.size === facts.accounts.length ? [...last.values()].sort()[0]! : null;
  };
  return { positions: of('positions'), realized: of('realized') };
}

/** days：計算用的交易日曆。 */
export function summarizeAnalysis(facts: TradingFacts, days: readonly string[], analysis: Analysis): Pick<AnalysisStatus, 'since' | 'counts' | 'coarse' | 'checks'> {
  const { totals, curve, episodes } = analysis.report();
  const { checks } = analysis;
  const countPlans = (basis: string): number => checks.plans.filter((p) => p.resolved === basis).length;
  const years = new Map<string, [string, string]>();
  const see = (reason: Reason, year: string): void => { const y = years.get(reason); years.set(reason, y ? [year < y[0] ? year : y[0], year > y[1] ? year : y[1]] : [year, year]); };
  const closeYear = new Map(facts.realized.map((r) => [r.id, r.closeDay.slice(0, 4)]));
  const now = analysis.through!.slice(0, 4);
  for (const u of analysis.units) if (u.reason) for (const l of u.lots) see(u.reason, l.realizedId === null ? now : closeYear.get(l.realizedId)!);
  // 整筆只有總數的（計算那邊不分批）：日子不在日曆上，或明細不齊。
  const split = new Set(analysis.units.flatMap((u) => u.lots.map((l) => l.realizedId)));
  const known = new Set(days);
  for (const r of facts.realized) if (r.closeDay <= analysis.through! && !split.has(r.id)) see(known.has(r.closeDay) ? 'lotsMissing' : 'badDay', r.closeDay.slice(0, 4));
  if (totals.coarse.items.some((i) => i.reason === 'holdingLots')) see('holdingLots', now);
  const groups = Map.groupBy(totals.coarse.items, (i) => i.reason);
  return {
    // 一天都排不出來、但有總數的：不寫的話畫面會以為一筆買賣都沒有。
    ...(curve.days[0] !== undefined ? { since: curve.days[0] } : totals.coarse.items.length ? { since: analysis.through! } : {}),
    counts: { realized: facts.realized.length, openLots: facts.openLots.length, instruments: new Set([...facts.realized, ...facts.openLots, ...totals.coarse.items].map((r) => r.instrument)).size, closed: episodes.list.length, open: episodes.open },
    coarse: [...groups].map(([reason, items]) => { const [from, to] = years.get(reason) ?? []; return { reason, items: items.length, unknown: items.filter((i) => i.pnl === null).length, instruments: new Set(items.map((i) => i.instrument)).size, ...(from === undefined || to === undefined ? {} : { from, to }) }; }).sort((a, b) => b.items - a.items || (a.reason < b.reason ? -1 : 1)),
    checks: {
      prices: checks.prices, quantity: checks.quantity.length, jumps: checks.jumps.length, unsplit: checks.unsplit, unsplitBy: checks.unsplitBy, included: checks.included, crossed: checks.crossed, unmatchedReceived: checks.unmatchedReceived.length, totals: totals.check.ok,
      plans: { list: countPlans('list'), net: countPlans('net'), unknown: countPlans('unknown') }, suggestLong: checks.suggestLong.length,
    },
  };
}

const REASONS: Readonly<Record<Reason, string>> = {
  lotsMissing: '買進的明細不齊', holdingLots: '還抱著的，買進的明細還對不上（賺賠用券商的未實現；這一檔不算勝負）', closeCost: '賣出的稅費倒推不出合理的數字', noMarket: '找不到那天是哪個市場（可能是興櫃，或下市以後才賣、還抱著的）', noPrice: '沒有收盤價', badDay: '日子對不上交易日，或庫存比算到的那天舊', feeMissing: '買進（融券是賣出）的手續費或稅不知道',
  dividendUnknown: '抱著的期間有除權息，每股多少還不知道', dividendInPnl: '不知道券商的損益裡含多少除權息', shortDividend: '融券、借券遇到除權息', rightsIssue: '現金增資除權', ratioUnknown: '減資或分割，換幾股還不知道',
  eventUnknown: '除權息、減資或分割還沒查齊，或股數和庫存對不上', priceFar: '買進或賣出的價格和那天的行情差兩倍以上，不照算', priceBasis: '分不出買進價是減資、分割以前還是以後的', stockDividend: '配股的股數對不上，或還沒進帳戶',
};
const STATES: Readonly<Record<Exclude<AnalysisStatus['state'], 'ok'>, string>> = {
  noAccounts: '還沒有證券帳戶的帳務：先照 accounting-status 收集', empty: '帳務裡還沒有平倉，也沒有庫存', notYet: '還沒有一天是帳務和行情都齊的，先不算',
};
const PLAN: Readonly<Record<Analysis['checks']['unsplitBy'][number]['basis'], string>> = { none: '沒填折扣、或在生效日以前', list: '照還沒打折的算', net: '照已經打過折的算', unknown: '分不出打過折了沒' };
export function analysisLines(s: AnalysisStatus): string[] {
  const out = [`日 K 更新到 ${s.sources.prices ?? '（還沒抓過）'}｜公司行動更新到 ${s.sources.actions ?? '（還沒抓過）'}｜股利更新到 ${s.sources.dividends ?? '（還沒抓齊過）'}`];
  if (s.sources.positions !== undefined) out.push(`帳務的庫存查到 ${s.sources.positions ?? '（還沒查齊）'}｜已實現查到 ${s.sources.realized ?? '（還沒查齊）'}`);
  if (s.state !== 'ok') return [`還沒算：${STATES[s.state]}`, ...out];
  const { counts, coarse, checks, cost } = s;
  out.unshift(`算到 ${s.through}，從 ${s.since ?? s.through} 起`);
  if (counts) out.push(`帳務：平倉 ${counts.realized} 筆、還沒賣的 ${counts.openLots} 批、${counts.instruments} 檔｜不算標成長期持有的：算得出勝負的 ${counts.closed} 段、還抱著（有明細的）${counts.open} 段`);
  if (coarse?.length) {
    out.push('算不出每天部位、只有總數的：');
    for (const c of coarse) out.push(`  ${REASONS[c.reason]}：${c.items} 項（${c.instruments} 檔${c.from === undefined ? '' : `，${c.from === c.to ? c.from : `${c.from}～${c.to}`} 年`}${c.unknown ? `；其中 ${c.unknown} 項還不知道賺賠` : ''}）`);
  } else out.push('每一段都算得出每天的部位');
  if (checks) {
    out.push(checks.totals ? '每天加起來和總數一樣' : '每天加起來和總數不一樣：算法有錯，回報給 AI');
    out.push('買賣價和那天的最高最低比（超出一點的多半是零股、盤後，照算；差兩倍以上的不照算；那天沒有行情、換幾股還不知道的比不了）：');
    for (const [name, p] of [['還沒賣的', checks.prices.open], ['平倉的', checks.prices.closed]] as const) out.push(`  ${name} ${p.lots} 批：差兩倍以上 ${p.far}、超出一點 ${p.near}、比不了 ${p.unseen}`);
    if (checks.quantity) out.push(`推出來的股數和存下的庫存不一樣：${checks.quantity} 檔`);
    if (checks.jumps) out.push(`沒有公司行動、一天卻漲跌太多：${checks.jumps} 次`);
    if (checks.unsplit) out.push(`賣出的費用拆不出稅與手續費：${checks.unsplit} 筆`);
    for (const g of checks.unsplitBy) {
      const left = [...g.percents.map(([n, count]) => `${n < 0 ? '比稅還少' : n >= 300 ? '三倍以上' : `約 ${n}%`} ${count} 筆`), ...(g.unknown ? [`算不出來 ${g.unknown} 筆`] : []), ...(g.small ? [`小額（公定不到 20 元，不比）${g.small} 筆`] : [])].join('、');
      out.push(`  ${PLAN[g.basis]}：${g.count} 筆（${g.from === g.to ? g.from : `${g.from}～${g.to}`} 年）｜扣掉稅以後，剩的是公定手續費（0.1425%）的：${left}｜其中現股當沖 ${g.cashDayTrade} 筆、融資當沖 ${g.marginDayTrade} 筆`);
    }
    const { included: x } = checks;
    if (x.without + x.with + x.followed + x.unknown) out.push(`抱過除息的融資平倉，券商的損益：看得出沒含股利 ${x.without} 筆、看得出含了 ${x.with} 筆、照其他筆的 ${x.followed} 筆、分不出來 ${x.unknown} 筆${x.noInterest + x.netPrice + x.moved ? `（其中明細沒寫利息的 ${x.noInterest} 筆、買進價可能扣過股利或看不出來的 ${x.netPrice} 筆、除權時股數可能換過的 ${x.moved} 筆）` : ''}；買進價像扣過股利的 ${x.looksNet} 筆、沒有扣過的 ${x.looksGross} 筆`);
    if (x.looksMoved + x.looksKept) out.push(`抱過除權的融資平倉，原本那一批的股數：像換過的 ${x.looksMoved} 筆、沒有換過的 ${x.looksKept} 筆`);
    out.push('抱著的期間遇到的（同一筆可能算在好幾種，融券不算；數字還沒補齊的可能是前面任何一種，也可能只是現金股利；數不到的是沒有買進明細、日子對不上或沒有行情）：');
    for (const [kind, of] of [['現股', checks.crossed.cash], ['融資', checks.crossed.margin]] as const) for (const [when, c, unit] of [['賣掉的', of.closed, '筆'], ['還抱著的', of.open, '批']] as const) out.push(`  ${kind}${when}：除權配股 ${c.stock} ${unit}、現金增資 ${c.rights} ${unit}、減資或分割 ${c.resized} ${unit}、官方的數字還沒補齊 ${c.pending} ${unit}、數不到 ${c.missing} ${unit}`);
    if (checks.unmatchedReceived) out.push(`你填的實收沒有照算（對不到除息日，或那一檔有明細對不上的）：${checks.unmatchedReceived} 筆`);
    const { list, net, unknown } = checks.plans;
    out.push(list + net + unknown ? `手續費折扣：填了 ${list + net + unknown} 份；券商給的手續費還沒打折的 ${list}、已經打過折的 ${net}、分不出來的 ${unknown}` : '手續費折扣：沒有填');
    if (checks.suggestLong) out.push(`抱超過一年、沒賣過，可以標成長期持有的：${checks.suggestLong} 檔`);
  }
  if (cost) out.push(`花了 ${cost.seconds} 秒（讀帳務 ${cost.readSeconds} 秒）｜記憶體最多多 ${cost.memoryMB} MB｜行情最久停頓 ${cost.pauseMs} 毫秒`);
  return out;
}
