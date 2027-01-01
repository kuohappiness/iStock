// 券商沒說的：抱過除息的融資，平倉的損益有沒有含現金股利（docs/tasks/trade-analysis.md 3.9）。
// 賣出的稅費算得出大概多少：把損益當成沒含、當成含了各倒推一次，只有一種合理就是那一種；兩種都合理的看同一個帳戶的其他筆。
import { floor } from './fees.ts';
import type { FeeBook } from './fees.ts';
import type { Event, Market } from './market.ts';
import type { ClosedLot, Realized } from './types.ts';

/** 抱過除息、券商沒說有沒有含股利的平倉各幾筆：看得出沒含、看得出含了、自己分不出來但照其他筆的、還是不知道的（其中明細沒寫利息的、買進價可能扣過股利的）；看買進價，像扣過股利的、沒有扣過的各幾筆。 */
export interface IncludedCheck { without: number; with: number; followed: number; unknown: number; noInterest: number; netPrice: number; looksNet: number; looksGross: number }
/** 同一個帳戶至少幾筆看得出來，而且沒有一筆相反，分不出來的才照一樣的。 */
const ENOUGH = 3;

/** 每一批扣掉平倉的稅費以前的損益（含除權息）。 */
export const beforeCost = (r: Realized, lots: readonly ClosedLot[]): number[] => lots.map((l) => (r.direction === 'long' ? 1 : -1) * (r.price - l.openPrice) * l.quantity - (l.fee ?? 0) - (l.tax ?? 0) - l.interest - l.borrowFee + (l.dividendInPnl ?? 0));

/** 只有現金、每股多少也知道；除權、換股數的那幾批股數會變，不猜。 */
const onlyCash = (e: Event): boolean => e.cash !== null && e.stock === 0 && e.ratio === 1 && e.refund === 0 && !e.rightsIssue;

type Read = 'without' | 'with';

/** priceGap：買進價加上 back 元、和賣出價，超出那天的最高最低幾倍（1 是都在裡面）；比不了、或中間有還沒查到的日子是 null。 */
export function readIncluded(realized: readonly Realized[], m: Market, fees: Pick<FeeBook, 'splitClose'>, priceGap: (r: Realized, lot: ClosedLot, end: number, back: number) => number | null): { realized: readonly Realized[]; found: IncludedCheck } {
  const found: IncludedCheck = { without: 0, with: 0, followed: 0, unknown: 0, noInterest: 0, netPrice: 0, looksNet: 0, looksGross: 0 };
  const asked: { at: number; account: string; noInterest: boolean; net: boolean; fits: Read[]; as: Record<Read, Realized> }[] = [];
  const accounts = new Map<string, { without: number; with: number; neither: number; net: number; gross: number }>();
  const out = [...realized];
  for (const [at, r] of realized.entries()) {
    const end = m.cal.at(r.closeDay);
    if (r.kind !== 'margin' || r.direction !== 'long' || end < 0 || end > m.last || !r.lots?.length || r.lots.some((l) => l.dividendInPnl !== null)) continue;
    const { events } = m.of(r.instrument);
    const crossed = r.lots.map((l) => { const open = m.cal.at(l.openDay); return events.filter((e) => e.at > open && e.at <= end); });
    if (!crossed.flat().some((e) => e.cash !== 0)) continue;
    const each = crossed.map((list) => list.reduce((n, e) => n + (e.cash ?? 0), 0));
    const parts = r.lots.map((l, i) => each[i]! * l.quantity);
    const sum = parts.reduce((n, x) => n + x, 0);
    const total = floor(sum);
    // 不到 1 元的，含不含都一樣。
    if (total < 1 && crossed.flat().every((e) => e.cash !== null)) { out[at] = { ...r, lots: r.lots.map((l) => ({ ...l, dividendInPnl: 0 })) }; continue; }
    const account = accounts.get(r.account) ?? { without: 0, with: 0, neither: 0, net: 0, gross: 0 };
    accounts.set(r.account, account);
    const cashOnly = crossed.flat().every(onlyCash);
    const gaps = r.lots.map((l) => priceGap(r, l, end, 0));
    // 買進價不在那天的最高最低裡，加回股利就在：像是券商從買進價扣掉了股利。反過來，本來就在、加回就不在：沒有扣過。
    const looks = (now: (gap: number) => boolean, back: (gap: number) => boolean): boolean => r.lots!.some((l, i) => { const then = crossed[i]!.every(onlyCash) ? priceGap(r, l, end, each[i]!) : null; return gaps[i] !== null && then !== null && now(gaps[i]!) && back(then); });
    const net = looks((g) => g > 1, (g) => g === 1);
    if (net) { account.net++; found.looksNet++; }
    if (looks((g) => g === 1, (g) => g > 1)) { account.gross++; found.looksGross++; }
    // 融資抱過夜一定有利息：沒寫的話，少掉的利息會被當成稅費。
    const noInterest = r.lots.some((l) => l.openDay < r.closeDay && !(l.interest > 0));
    const plain = cashOnly && !noInterest && r.lots.every((l) => l.fee !== null && l.tax !== null) && gaps.every((g) => g === 1);
    const as = (dividend: number): Realized => {
      const lots = r.lots!.map((l, i) => ({ ...l, dividendInPnl: dividend * (parts[i]! / sum) }));
      return { ...r, lots, closeCost: beforeCost(r, lots).reduce((n, x) => n + x, 0) - r.pnl };
    };
    const both = { without: as(0), with: as(total) };
    // 不看使用者填的折扣：填錯的話會把對的那一種排掉。
    const fits = !plain ? [] : (['without', 'with'] as const).filter((k) => fees.splitClose({ account: r.account, instrument: r.instrument, kind: r.kind, direction: r.direction, day: r.closeDay, amount: r.price * r.quantity, dayTradeAmount: 0, cost: both[k].closeCost!, anyPlan: true }) !== null);
    if (fits.length === 1) account[fits[0]!]++; else if (plain && !fits.length) account.neither++;
    asked.push({ at, account: r.account, noInterest, net, fits, as: both });
  }
  for (const { at, account, noInterest, net, fits, as } of asked) {
    const n = accounts.get(account)!;
    // 說不通的比看得出來的還多，多半是認的方法不適用，不照其他筆的。
    const usual = n.neither > n.without + n.with ? undefined : n.with === 0 && n.without >= ENOUGH ? 'without' : n.without === 0 && n.with >= ENOUGH ? 'with' : undefined;
    const sure = fits.length === 1;
    // 像扣過股利的不比沒扣過的少，這個帳戶的都不能這樣認；比較少的當成湊巧，只有那一筆不認。
    const blocked = n.net > 0 && n.net >= n.gross;
    const kind = blocked ? undefined : sure ? fits[0] : fits.find((k) => k === usual);
    if (!kind) { found.unknown++; if (blocked || net) found.netPrice++; else if (noInterest) found.noInterest++; continue; }
    if (sure) found[kind]++; else found.followed++;
    out[at] = as[kind];
  }
  return { realized: out, found };
}
