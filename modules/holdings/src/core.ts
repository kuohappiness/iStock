// 庫存面板寫什麼（docs/tasks/accounting.md 第 3 段 3b 第 2、3 點）：把帳務的樣子（AccountView）換成要寫的字與順序。純計算、不碰 DOM。
// 這裡的字都沒有股數與金額：那些只由 SDK 的 amountText 寫（panel.ts、widget.ts），遮住時才不會漏。
import { change, localParts, marketDays, parseInstrumentId } from '@istock/sdk';
import type { AccountView, HoldingBlock, HoldingKind, HoldingRow, InstrumentId, Micros, Position, Quote, RefreshReason } from '@istock/sdk';

/** 台北時間：帳務的時間都是台灣的券商給的。 */
const HOME = 'TWSE';
const pad = (n: number) => String(n).padStart(2, '0');
const parts = (ts: Micros) => {
  const { day, microsOfDay } = localParts(ts, HOME);
  const minutes = Math.floor(microsOfDay / 60_000_000);
  return { day, clock: `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}` };
};
/** 庫存是什麼時候的：今天 13:05、昨天 20:00、12/1 20:00。 */
export function whenText(at: Micros, now: Micros): string {
  const { day, clock } = parts(at);
  const today = parts(now).day;
  if (day === today) return `今天 ${clock}`;
  if (Date.parse(today) - Date.parse(day) === 86_400_000) return `昨天 ${clock}`;
  const [, m, d] = day.split('-').map(Number);
  return `${m}/${d} ${clock}`;
}

/** 券商那次給的市值，只拿來排順序：價格跳動時順序不變。 */
const size = (p: Position) => ((p.lastPrice ?? p.avgPrice) * p.quantity * p.multiplier) / 10 ** p.priceDecimals;
/** 同一檔：找不到市場的只有代號。 */
export const stockOf = (p: Position): string => p.instrument ?? `?:${p.symbol}`;

/** 畫面上的順序：市值大的在前，找不到市場的在最後；同一檔的（現股、融資、不同帳戶）放在一起。 */
export function ordered<T extends { position: Position }>(rows: readonly T[]): T[] {
  const total = new Map<string, number>();
  for (const { position: p } of rows) total.set(stockOf(p), (total.get(stockOf(p)) ?? 0) + size(p));
  const rank = (p: Position) => [p.instrument === null ? 1 : 0, -total.get(stockOf(p))!] as const;
  return rows.map((row, i) => ({ row, i, key: rank(row.position), id: stockOf(row.position) }))
    .sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) || a.i - b.i).map((x) => x.row);
}
/** 庫存群組裡有哪幾檔（換上一檔、下一檔用），順序和面板一樣。 */
export const instrumentsOf = (view: AccountView | null): InstrumentId[] =>
  [...new Set(ordered(view?.rows ?? []).flatMap(({ position }) => (position.instrument === null ? [] : [position.instrument])))];

/** short：放不下時只寫一個字。 */
export interface Tag { text: string; short?: string }
const KIND_TAGS: Readonly<Record<HoldingKind, Tag | undefined>> = { cash: undefined, margin: { text: '融資', short: '資' }, short: { text: '融券', short: '券' }, sblShort: { text: '借券', short: '借' } };
/** 帳戶的代稱在畫面上只寫後面那一段（券商名稱-S1 寫 S1）。 */
const accountName = (ref: string) => ref.slice(ref.lastIndexOf('-') + 1);
/** 股名後面的標籤：哪一種部位；不只一個帳戶時是哪一個；和合計不同幣別的寫幣別。 */
export function tagsOf(p: Position, view: AccountView): Tag[] {
  const kind = KIND_TAGS[p.kind];
  const plain = [view.accounts.length > 1 ? accountName(p.accountRef) : '', view.total && view.total.currency !== p.currency ? p.currency : ''];
  return [...(kind ? [kind] : []), ...plain.filter(Boolean).map((text) => ({ text }))];
}

/** 這一列為什麼沒有損益（兩行）。 */
export const BLOCKED: Readonly<Record<HoldingBlock, readonly [string, string]>> = {
  corporateAction: ['除權息等調整過價格', '按「更新」重查才算得準'],
  actionsUnknown: ['還沒確認有沒有除權息', '先不算損益'],
  venue: ['找不到是哪個市場', '沒算進合計'],
  price: ['沒有現價', '沒算進合計'],
};

/** 「更新」沒查成的原因。 */
const FAILED: Readonly<Record<RefreshReason, string>> = {
  timeout: '券商沒有回應', failed: '沒有查成', limited: '券商說今天查太多次了', dropped: '行情斷線，先停了', cancelled: '取消了更新',
  connections: '券商的連線快滿了，先不查', market: '行情還沒連上', busy: '正在收集，沒有輪到', confirm: '還沒確認是哪個帳戶',
  noKey: '還沒設定帳務金鑰', unsupported: '現在的行情來源不能查庫存', daily: '今天更新的次數用完了', recent: '剛剛才更新過',
};
/** 現在按不動的原因；剛更新過的（一分鐘內）不另外寫，按鈕變淡就好。 */
function blockedText({ reason, until }: { reason: RefreshReason; until?: Micros }): string {
  switch (reason) {
    case 'recent': return '';
    case 'limited': case 'daily': return `${FAILED[reason]}，明天才能再更新`;
    case 'dropped': return until === undefined ? '今天更新時斷線兩次，明天才能再更新' : `更新時行情斷過線，${parts(until).clock} 以後才能再更新`;
    case 'market': return '行情連上以後才能更新';
    case 'confirm': return '要先在伺服器上確認是哪個帳戶，才能更新';
    case 'noKey': return '伺服器還沒設定帳務金鑰，不能更新';
    case 'busy': return '伺服器正在忙，等一下才能更新';
    default: return FAILED[reason];
  }
}

/** icon：只放圖示，label 是唸給螢幕閱讀器聽、滑鼠停上去看到的。 */
export interface Action { label: string; does: 'refresh' | 'cancel' | null; icon?: true }
export interface Summary {
  /** rows 有庫存；其他的中間寫一段話。 */
  mode: 'rows' | 'message';
  message?: { title: string; text: string };
  /** 現在在查還是沒查成；平常是空的，時間寫在按鈕上。 */
  line: { text: string; warn: boolean };
  /** 時間寫在按鈕上時，唸給螢幕閱讀器聽的那一句（更新好了才聽得到）。 */
  spoken: string;
  /** 按鈕，平常連庫存的時間一起寫；does 是 null 時不能按。 */
  action: Action;
  /** 合計旁邊：沒算進去的、還沒確認的（warn），不含哪幾種帳戶、為什麼不能更新。 */
  notes: { text: string; warn: boolean }[];
  /** 「今天」算不出來的有幾檔。 */
  todayMissing: number;
  /** 不只一個帳戶時，每一個是什麼時候的。 */
  accounts: string[];
}

const stocks = (rows: readonly HoldingRow[]) => new Set(rows.map((r) => stockOf(r.position))).size;
/** 這一列沒算進合計。 */
export const excluded = (row: HoldingRow, view: AccountView): boolean => row.value.blocked !== null || row.position.currency !== view.total?.currency;

/** 上一次「更新」沒查成的原因；之後又查到了就不算。 */
function failedOf(view: AccountView): RefreshReason | undefined {
  const { last } = view.refresh;
  const times = view.accounts.flatMap((a) => (a.at === null ? [] : [a.at]));
  return last && !last.ok && !(times.length > 0 && Math.min(...times) > last.at) ? last.reason ?? 'failed' : undefined;
}
/** 沒在查的時候，「更新」那顆按鈕。 */
const askAgain = (view: AccountView, online: boolean): Action => ({ label: failedOf(view) ? '再試一次' : '更新', does: view.refresh.blocked || !online ? null : 'refresh' });

export function summarize(view: AccountView, now: Micros, online: boolean): Summary {
  const times = view.accounts.flatMap((a) => (a.at === null ? [] : [a.at]));
  // 不只一個帳戶時寫最舊的那一個：不讓人以為全部都是新的
  const oldest = times.length ? Math.min(...times) : undefined;
  const since = oldest === undefined ? undefined : whenText(oldest, now);
  const { state, blocked } = view.refresh;
  const failed = failedOf(view);

  const line = state === 'running' ? { text: since ? `正在向券商重查，先看${since} 的` : '正在向券商查', warn: false }
    : state === 'queued' ? { text: `正在收集，可能要等幾分鐘${since ? `，先看${since} 的` : ''}`, warn: false }
      : failed ? { text: `${FAILED[failed]}${since ? `，還是${since} 的庫存` : ''}`, warn: failed !== 'cancelled' }
        : { text: '', warn: false };
  const spoken = state === 'idle' && !failed && since ? `${since} 的庫存` : '';
  const action: Action = state === 'running' ? { label: '查詢中', does: null }
    : state === 'queued' ? { label: '取消', does: 'cancel' }
      : failed ? askAgain(view, online)
        : { ...askAgain(view, online), label: `即時部位更新${since ? `(${since.replace(/^今天 /, '')})` : ''}` };

  const notes: Summary['notes'] = [];
  const out = stocks(view.rows.filter((r) => excluded(r, view)));
  if (view.problem && view.rows.length) notes.push({ text: '伺服器打不開帳務資料', warn: true });
  if (out) notes.push({ text: `${out} 檔沒算進去`, warn: true });
  if (view.accounts.some((a) => a.emptyAt !== null)) notes.push({ text: '查到空的，還沒確認', warn: true });
  if (view.accounts.some((a) => a.unreadableAt !== null)) notes.push({ text: '最近一次查到的看不懂', warn: true });
  if (view.notCovered.length) notes.push({ text: `不含${view.notCovered.map((k) => (k === 'futures' ? '期貨' : '複委託')).join('、')}`, warn: false });
  if (!view.collecting && view.rows.length) notes.push({ text: '每天的收集沒打開', warn: false });
  const why = state === 'idle' && blocked && blocked.reason !== failed ? blockedText(blocked) : '';
  if (why) notes.push({ text: why, warn: false });

  const accounts = view.accounts.length > 1 ? view.accounts.map((a) => `${accountName(a.accountRef)}：${a.at === null ? '還沒有查成過' : `${whenText(a.at, now)} 的`}`) : [];
  const base = { line, spoken, action, notes, accounts, todayMissing: stocks(view.rows.filter((r) => !excluded(r, view) && r.value.today === undefined)) };
  if (view.rows.length) return { ...base, mode: 'rows' };
  return { ...base, mode: 'message', message: messageOf(view, oldest !== undefined) };
}

function messageOf(view: AccountView, had: boolean): { title: string; text: string } {
  if (view.problem) return { title: '伺服器打不開帳務資料', text: '不是沒有庫存。原因在伺服器上跑 accounting-status 看得到。' };
  if (view.accounts.some((a) => a.emptyAt !== null)) return { title: '查到空的，還沒確認', text: '等每天的收集核對過，才會當成沒有庫存。' };
  // 還有帳戶沒查成的、最近一次看不懂的：不能說沒有庫存
  const unsure = view.accounts.filter((a) => a.at === null || a.unreadableAt !== null);
  if (had && unsure.length) {
    const why = unsure.map((a) => `${view.accounts.length > 1 ? `${accountName(a.accountRef)} ` : ''}${a.at === null ? '還沒有查成過' : '最近一次查到的看不懂'}`).join('、');
    return { title: '還不能確定沒有庫存', text: `${why}，按「更新」再查一次。` };
  }
  if (had) return { title: '現在沒有庫存', text: `剛買的要按「更新」${view.collecting ? '，或等晚上 8 點自動存' : ''}。` };
  return { title: '還沒有庫存的資料', text: view.collecting ? '交易日晚上 8 點會自動存，或按「更新」現在查。' : '每天的收集還沒打開：在伺服器上跑 accounting-auto on，或按「更新」現在查。' };
}

/** 持股比重：一段一檔，照市值大的在前。share 是佔合計市值多少（1 是全部）；pct 是今天的漲跌幅。 */
export interface Weight { id: string; name: string; share: number; pct: number }
export function weights(view: AccountView, quote: (id: InstrumentId) => Quote | undefined): Weight[] {
  const sum = new Map<string, { name: string; market: number; pct: number }>();
  for (const row of view.rows) {
    if (excluded(row, view)) continue;
    const { position: p, value } = row;
    const had = sum.get(stockOf(p));
    if (had) { had.market += value.market!; continue; }
    sum.set(stockOf(p), { name: p.name, market: value.market!, pct: change(value.price, p.instrument === null ? undefined : quote(p.instrument)?.referencePrice)?.pct ?? 0 });
  }
  const all = [...sum.values()].reduce((n, x) => n + x.market, 0);
  return all > 0 ? [...sum].map(([id, x]) => ({ id, name: x.name, share: x.market / all, pct: x.pct })).sort((a, b) => b.share - a.share || (a.id < b.id ? -1 : 1)) : [];
}

/**
 * 個股頁那一行：這一檔前一個交易日收盤後與現在各有多少。好幾列（現股與融資、不同帳戶）的股數加總，均價不合併；
 * 多空都有的不加，只寫幾筆。這裡的字沒有股數與金額，股數由畫面用 amountText 寫。
 */
export interface Holding {
  /** 只有一列時才有均價。 */
  one: Position | undefined;
  /** 現在有幾列；今天賣光的是 0。 */
  count: number;
  tags: Tag[];
  /** 多空都有：下面的股數都沒有。 */
  mixed: boolean;
  /** 前一個交易日收盤後的股數，那天沒存到是 undefined；label 是「昨」，資料的交易日不是今天的（週末、半夜）寫日期。 */
  before: { label: string; quantity: number | undefined };
  /** 現在的股數與單位。 */
  now: number; unit: string;
  /**
   * 「現在」是什麼時候查的。note 是只有幾個帳戶沒含那一天的交易、或有帳戶從沒查成過；hint 是滑鼠停上去的全文。
   * due 是該重查了：開盤以後還沒查過，或開盤前、前一個交易日收盤後也沒查過；label 是少了哪一天的。
   */
  asOf: { time: string; note: string; hint: string; due: boolean; label: string };
  /** 損益；有一列算不出來就沒有，why 是原因。 */
  unrealized: number | undefined; ratio: number | undefined; why: string;
}
/** 個股頁那一行的「更新」：該重查時寫字，查過今天的只留一顆圖示。action 沒有是現在不能查（該重查的、剛才沒查成的，text 或 title 寫出來）；剛查過一分鐘內的按鈕還在、只是變淡。 */
export interface LineRefresh { text: string; warn: boolean; title: string; action: Action | undefined }
export function lineRefresh(view: AccountView, asOf: Holding['asOf'], online: boolean): LineRefresh {
  const none = { text: '', warn: false, title: '', action: undefined };
  const { state, blocked } = view.refresh;
  if (state === 'running') return { ...none, action: { label: '查詢中', does: null } };
  if (state === 'queued') return { ...none, title: '正在收集，可能要等幾分鐘', action: { label: '排隊中', does: null } };
  const failed = failedOf(view);
  const missed = failed && failed !== 'cancelled' ? FAILED[failed] : '';
  if (!online || (blocked && blocked.reason !== 'recent')) {
    // 查過今天的平常不寫；再查一次卻沒查成（例如查到一半斷線）要寫，不然像已經是最新的
    if (!asOf.due && !missed) return none;
    return { ...none, text: !asOf.due ? missed : asOf.note ? '' : `未含${asOf.label}`, warn: !asOf.due, title: online && blocked ? blockedText(blocked) : '連上伺服器以後才能更新' };
  }
  const action = askAgain(view, online);
  if (missed) return { text: missed, warn: true, title: '', action };
  return { ...none, action: asOf.due ? action : { ...action, label: '更新', icon: true } };
}

const shortDay = (day: string) => day.split('-').slice(1).map(Number).join('/');
export function holdingOf(view: AccountView | null, id: InstrumentId | undefined, now: Micros): Holding | undefined {
  const rows = view?.rows.filter((r) => r.position.instrument === id) ?? [];
  const closed = view?.closed?.filter((c) => c.instrument === id) ?? [];
  const all = [...rows.map((r) => r.position), ...closed];
  if (id === undefined || !view || !all.length) return undefined;
  const one = rows.length === 1 ? rows[0]!.position : undefined;
  const short = all[0]!.side === 'short';
  const mixed = all.some((p) => (p.side === 'short') !== short);

  const { day } = all[0]!;
  const market = marketDays(parseInstrumentId(id).venue);
  const today = parts(now).day;
  const current = day === null || day === today;
  const prevDay = day === null ? undefined : all[0]!.prevDay ?? market.previous(day);
  const beforeLabel = current || !prevDay ? '昨' : shortDay(prevDay);
  const before = all.some((p) => p.prevQuantity === null) ? undefined : all.reduce((n, p) => n + p.prevQuantity!, 0);
  const quantity = rows.reduce((n, r) => n + r.position.quantity, 0);

  // 不只一個帳戶時看最舊的那一個：有一個還沒重查、從沒查成過，就要寫出來
  const times = view.accounts.flatMap((a) => (a.at === null ? [] : [a.at]));
  const [oldest, newest] = [Math.min(...times), Math.max(...times)];
  // 開盤以後要今天查的；開盤前今天還沒有交易，前一個交易日收盤後查過的就夠了
  const opened = day === null ? -Infinity : market.regular(day)[0]!.start;
  const early = now < opened;
  const since = day === null ? Infinity : early ? market.regular(prevDay!).at(-1)!.end : opened;
  const label = early ? shortDay(prevDay!) : current ? '今天' : shortDay(day!);
  const never = view.accounts.some((a) => a.at === null);
  const due = never || oldest < since;
  const at = parts(oldest);
  const time = at.day === today ? at.clock : whenText(oldest, now);
  const note = never || (due && newest >= since) ? '有帳戶未更新' : '';
  const asOf = { time, note, due, label, hint: !due ? '' : early ? `${label} 收盤後還沒重查` : `不含${label}的交易` };

  const bad = rows.find((r) => r.value.blocked)?.value.blocked;
  const unsure = view.accounts.some((a) => a.emptyAt !== null && all.some((p) => p.accountRef === a.accountRef));
  const sum = (f: (r: HoldingRow) => number | undefined) => rows.reduce((n, r) => n + (f(r) ?? 0), 0);
  const cost = sum((r) => r.value.cost);
  const unrealized = bad || !rows.length ? undefined : sum((r) => r.value.unrealized);
  return {
    one, count: rows.length, mixed,
    tags: one ? tagsOf(one, view) : [...(short && !mixed ? [{ text: '空方', short: '空' }] : []), ...(rows.length > 1 && !mixed ? [{ text: `${rows.length} 筆` }] : [])],
    before: { label: beforeLabel, quantity: mixed ? undefined : before },
    now: quantity, unit: one && one.multiplier !== 1 ? '口' : '股',
    asOf,
    unrealized, ratio: unrealized !== undefined && cost > 0 ? unrealized / cost : undefined,
    why: unsure ? '查到空的，還沒確認' : bad ? BLOCKED[bad][0] : mixed ? '多空都有，股數不合計' : '',
  };
}

export const toneOf = (n: number | undefined): 'up' | 'down' | 'flat' => (n === undefined || n === 0 ? 'flat' : n > 0 ? 'up' : 'down');
