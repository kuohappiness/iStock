// 券商沒說的：抱過除息的融資，平倉的損益有沒有含現金股利（docs/tasks/trade-analysis.md 3.9）。
// 賣出的稅費算得出大概多少：把損益當成沒含、當成含了各倒推一次，只有一種合理就是那一種；兩種都合理的看同一個帳戶的其他筆。
// 抱過除權的，配股要在另外一批才照算：原本那一批的股數、買進價被換過的話，股利的股數也跟著變。
import { floor } from './fees.ts';
import type { FeeBook } from './fees.ts';
import type { Event, Market } from './market.ts';
import type { ClosedLot, Realized } from './types.ts';

/** 抱過除息、券商沒說有沒有含股利的平倉各幾筆：看得出沒含、看得出含了、自己分不出來但照其他筆的、還是不知道的（其中明細沒寫利息的、買進價可能扣過股利的）；看買進價，像扣過股利的、沒有扣過的各幾筆。抱過除權的另外看原本那一批：moved 是因為股數或買進價可能換過才不知道的；looksMoved、looksKept 是像換過的、沒有換過的各幾筆。 */
export interface IncludedCheck { without: number; with: number; followed: number; unknown: number; noInterest: number; netPrice: number; looksNet: number; looksGross: number; moved: number; looksMoved: number; looksKept: number }
/** 同一個帳戶至少幾筆看得出來，而且沒有一筆相反，分不出來的才照一樣的。 */
const ENOUGH = 3;

/** 每一批扣掉平倉的稅費以前的損益（含除權息）。 */
export const beforeCost = (r: Realized, lots: readonly ClosedLot[]): number[] => lots.map((l) => (r.direction === 'long' ? 1 : -1) * (r.price - l.openPrice) * l.quantity - (l.fee ?? 0) - (l.tax ?? 0) - l.interest - l.borrowFee + (l.dividendInPnl ?? 0));

/** 現金與配股每股多少都知道；換股數、現金增資的不猜。 */
const known = (e: Event): boolean => e.cash !== null && e.stock !== null && e.ratio === 1 && e.refund === 0 && !e.rightsIssue;
const isGift = (lot: ClosedLot): boolean => lot.openPrice === 0;
/** 融資買進的一定是整張。 */
const BOARD_LOT = 1000;

type Read = 'without' | 'with';
/** 一個帳戶的證據各幾筆。neither 是兩種都說不通的；net、gross 是買進價像扣過股利的、沒有扣過的。 */
type Tally = Record<Read | 'neither' | 'net' | 'gross', number>;
const none = (): Tally => ({ without: 0, with: 0, neither: 0, net: 0, gross: 0 });
const NOTHING = { shares: 'none' as Shares, net: false, gross: false, stays: false };
/** 抱過除權的，原本那一批有沒有換過：none 是沒抱過除權，gifted 是買進價看不出來、但配股在明細裡真的是另外一批；unsure 是都看不出來。 */
type Shares = 'none' | 'kept' | 'gifted' | 'unsure' | 'moved';

/** priceGap：買進價當成 price 時，和賣出價超出那天的最高最低幾倍（1 是都在裡面）；比不了、或中間有還沒查到的日子是 null。giftFrom：配股是哪一天除權的，在日曆上的位置。gifts：「帳戶|代號」在明細裡有 0 元的配股進來的那幾次除權。 */
export function readIncluded(realized: readonly Realized[], m: Market, fees: Pick<FeeBook, 'splitClose'>, priceGap: (r: Realized, lot: ClosedLot, end: number, price: number) => number | null, giftFrom: (instrument: string, openDay: string) => number | undefined, gifts: ReadonlyMap<string, ReadonlySet<number>>): { realized: readonly Realized[]; found: IncludedCheck } {
  const found: IncludedCheck = { without: 0, with: 0, followed: 0, unknown: 0, noInterest: 0, netPrice: 0, looksNet: 0, looksGross: 0, moved: 0, looksMoved: 0, looksKept: 0 };
  const asked: { at: number; account: string; cashOnly: boolean; noInterest: boolean; net: boolean; shares: Shares; fits: Read[]; as: Record<Read, Realized> }[] = [];
  // 只抱過除息的另外記一份：抱過除權的自己可能都不能信，不能替它們作證。
  const accounts = new Map<string, { all: Tally; cashOnly: Tally; moved: number; kept: number }>();
  const out = [...realized];
  for (const [at, r] of realized.entries()) {
    const end = m.cal.at(r.closeDay);
    if (r.kind !== 'margin' || r.direction !== 'long' || end < 0 || end > m.last || !r.lots?.length || r.lots.some((l) => l.dividendInPnl !== null)) continue;
    const { events } = m.of(r.instrument);
    const crossed = r.lots.map((l) => { const open = m.cal.at(l.openDay); return events.filter((e) => e.at > open && e.at <= end); });
    if (!crossed.flat().some((e) => e.cash !== 0 || e.stock !== 0)) continue;
    const account = accounts.get(r.account) ?? { all: none(), cashOnly: none(), moved: 0, kept: 0 };
    accounts.set(r.account, account);
    const each = crossed.map((list) => list.reduce((n, e) => n + (e.cash ?? 0), 0));
    const gifted = gifts.get(`${r.account}|${r.instrument}`);
    const looks = r.lots.map((l, i) => {
      if (isGift(l) || !crossed[i]!.every(known)) return NOTHING;
      const gap = (price: number): number => priceGap(r, l, end, price) ?? Number.NaN;
      const [now, back] = [gap(l.openPrice), gap(l.openPrice + each[i]!)];
      // 券商可能等配股進了帳戶才換，所以除權好幾次的，換到每一次的都要看：倍數，和到那時為止的股利。
      let [grown, paid] = [1, 0];
      const steps = crossed[i]!.map((e) => ({ grown: grown *= 1 + e.stock!, paid: paid += e.cash! })).filter((x) => x.grown > 1);
      // 買進價不在那天的最高最低裡，照配股率換回去就在：像是換過。本來就在、換回去就不在：沒有換過。
      const stays = now === 1 && steps.every((x) => gap(l.openPrice * x.grown) > 1);
      const scaled = now > 1 && steps.some((x) => gap(l.openPrice * x.grown) === 1 || gap(l.openPrice * x.grown + x.paid) === 1);
      // 有配股進來的，可能和配股湊整張賣，不是整張也正常。
      const odd = l.quantity % BOARD_LOT !== 0 && !gifted;
      const shares: Shares = !steps.length ? 'none' : odd || scaled ? 'moved' : stays ? 'kept' : crossed[i]!.every((e) => e.stock === 0 || gifted?.has(e.at)) ? 'gifted' : 'unsure';
      // 加回股利就在：像是券商從買進價扣掉了股利。本來就在、加回就不在：沒有扣過。換過的不能這樣比。
      return { shares, net: shares !== 'moved' && now > 1 && back === 1, gross: shares !== 'moved' && shares !== 'unsure' && now === 1 && back > 1, stays };
    });
    const some = (is: Shares): boolean => looks.some((x) => x.shares === is);
    const shares: Shares = some('moved') ? 'moved' : some('unsure') ? 'unsure' : some('gifted') ? 'gifted' : some('kept') ? 'kept' : 'none';
    // 不是整張、買進價卻沒換過的，兩邊都不算。
    if (looks.some((x) => x.shares === 'moved' && !x.stays)) { account.moved++; found.looksMoved++; }
    if (looks.some((x) => x.shares === 'kept' || x.shares === 'gifted')) { account.kept++; found.looksKept++; }
    if (!crossed.flat().some((e) => e.cash !== 0)) continue;
    const parts = r.lots.map((l, i) => each[i]! * l.quantity);
    const sum = parts.reduce((n, x) => n + x, 0);
    const total = floor(sum);
    // 不到 1 元的，含不含都一樣。
    if (total < 1 && crossed.flat().every((e) => e.cash !== null)) { out[at] = { ...r, lots: r.lots.map((l) => ({ ...l, dividendInPnl: 0 })) }; continue; }
    const cashOnly = crossed.flat().every((e) => e.stock === 0);
    const count = (what: keyof Tally): void => { account.all[what]++; if (cashOnly) account.cashOnly[what]++; };
    const net = looks.some((x) => x.net);
    if (net) { count('net'); found.looksNet++; }
    if (looks.some((x) => x.gross)) { count('gross'); found.looksGross++; }
    // 融資抱過夜一定有利息：沒寫的話，少掉的利息會被當成稅費。配股沒有借錢，本來就沒有。
    const noInterest = r.lots.some((l) => l.openDay < r.closeDay && !(l.interest > 0) && !isGift(l));
    // 配股除權以後、進帳以前又遇到除息這類的事：算不算它的，券商沒說。
    const between = r.lots.some((l) => { const from = isGift(l) ? giftFrom(r.instrument, l.openDay) : undefined; return from !== undefined && events.some((e) => e.at > from && e.at <= m.cal.at(l.openDay)); });
    const plain = crossed.flat().every(known) && !noInterest && !between && r.lots.every((l) => isGift(l) || (l.fee !== null && l.tax !== null)) && r.lots.every((l) => priceGap(r, l, end, l.openPrice) === 1);
    const as = (dividend: number): Realized => {
      const lots = r.lots!.map((l, i) => ({ ...l, dividendInPnl: dividend * (parts[i]! / sum) }));
      return { ...r, lots, closeCost: beforeCost(r, lots).reduce((n, x) => n + x, 0) - r.pnl };
    };
    const both = { without: as(0), with: as(total) };
    // 不看使用者填的折扣：填錯的話會把對的那一種排掉。
    const fits = !plain ? [] : (['without', 'with'] as const).filter((k) => fees.splitClose({ account: r.account, instrument: r.instrument, kind: r.kind, direction: r.direction, day: r.closeDay, amount: r.price * r.quantity, dayTradeAmount: 0, cost: both[k].closeCost!, anyPlan: true }) !== null);
    // 股數自己都看不準的，不拿來當別筆的證據。
    if (shares !== 'moved' && shares !== 'unsure') { if (fits.length === 1) count(fits[0]!); else if (plain && !fits.length) count('neither'); }
    asked.push({ at, account: r.account, cashOnly, noInterest, net, shares, fits, as: both });
  }
  for (const { at, account, cashOnly, noInterest, net, shares, fits, as } of asked) {
    const { all, cashOnly: own, moved: gone, kept } = accounts.get(account)!;
    const n = cashOnly ? own : all;
    // 說不通的比看得出來的還多，多半是認的方法不適用，不照其他筆的。
    const usual = n.neither > n.without + n.with ? undefined : n.with === 0 && n.without >= ENOUGH ? 'without' : n.without === 0 && n.with >= ENOUGH ? 'with' : undefined;
    const sure = fits.length === 1;
    // 像扣過股利的不比沒扣過的少，這個帳戶的都不能這樣認；比較少的當成湊巧，只有那一筆不認。
    const netted = [n, all].some((x) => x.net > 0 && x.net >= x.gross);
    // 抱過除權的要看得到沒扣過的才認，一筆證據都沒有也不認。
    const blocked = netted || (!cashOnly && all.gross === 0);
    // 股數有沒有換過也一樣，可是不照其他筆的：別筆沒換過，可能只是配股進帳以前就賣掉了。
    const moved = shares === 'moved' || shares === 'unsure' || (shares !== 'none' && gone >= kept);
    const kind = blocked || moved ? undefined : sure ? fits[0] : fits.find((k) => k === usual);
    if (!kind) { found.unknown++; if (net || (!moved && (netted || (blocked && fits.length)))) found.netPrice++; else if (moved) found.moved++; else if (noInterest) found.noInterest++; continue; }
    if (sure) found[kind]++; else found.followed++;
    out[at] = as[kind];
  }
  return { realized: out, found };
}
