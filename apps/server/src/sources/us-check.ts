// 美股的核對（docs/tasks/us-stocks.md 第 2 段第 3 點）：官方文件沒寫清楚的，用真行情對一次，打開美股（3c）之前跑。只讀，不經過核心：伺服器還沒打開美股也能跑。
// 用轉接器那一套換算（createUsMarket）自己算一遍，再和來源的原始資料比。夜盤、盤前、正規盤、盤後各跑一次，答案才齊。
// 結果是一行一行的「是、否、筆數、比例、時間」；價格、量、金額一律不回，也不寫進 log。比例是兩個量相除，四捨五入到兩位。
import { createUsMarket, SSE_US_BIDASK, SSE_US_TICK, usTime } from '@istock/adapter-sinopac';
import type { ShioajiClient, WireUsBidAsk, WireUsInfo, WireUsSnapshot, WireUsTick } from '@istock/adapter-sinopac';
import { localParts, MICROS_PER_MINUTE } from '@istock/model';
import type { Bar, InstrumentId, MarketDays, Micros, Trade, TradingDay } from '@istock/sdk';
import { createBarSynthesizer } from '../core/bars.ts';
import { fieldsOf, probeQuotes } from './probe-kit.ts';
import type { SseEvent, StreamSummary } from './probe-kit.ts';
import { sessionLabel } from './us-probe.ts';

export const US_CHECK_MAX_SECONDS = 300;
/** 兩檔成交多的，加一檔代號有點的。 */
const MAIN = 'US:SPY';
const OTHER = 'US:NVDA';
const DOTTED = 'US:BRK.A';
/** 比「正規盤最後一根的收盤」與「換日後的參考價」的那幾檔：成交多的與少一點的都有。 */
const CLOSES = ['SPY', 'QQQ', 'VTI', 'NVDA', 'AAPL', 'MSFT', 'TSLA', 'AMZN', 'META', 'KO', 'JPM', 'F'].map((c): InstrumentId => `US:${c}`);
const CENT = 100;
const KIND = { security_type: 'STK', region: 'US' } as const;
const SESSIONS = ['PreMarket', 'Regular', 'AfterHours', 'Overnight'];
const SESSION_IDS: Readonly<Record<string, string>> = { PreMarket: 'pre', Regular: 'regular', AfterHours: 'post', Overnight: 'overnight' };
/** 同一個價：差不到萬分之五（來源的小數位數不一定一樣、兩份資料差一兩筆成交）。 */
const SAME = 0.0005;
/** 前後兩筆算價格的成交差這麼多：可能放進了不該算的。 */
const JUMP = 0.005;
const MAX_KINDS = 60;
const MAX_LAGS = 20_000;

const codeOf = (id: InstrumentId) => id.slice(id.indexOf(':') + 1);
const yes = (v: boolean | undefined) => (v === undefined ? '沒有資料' : v ? '是' : '否');
const near = (a: number | null | undefined, b: number | null | undefined, within = SAME) => (!a || !b ? undefined : Math.abs(a - b) <= Math.abs(b) * within);
const ratio = (a: number, b: number) => (a > 0 && b > 0 ? String(Math.round((a / b) * 100) / 100) : '沒有資料');
const sum = (list: readonly number[]) => list.reduce((a, b) => a + b, 0);
const median = (list: readonly number[]) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] ?? 0;
/** 美東的時刻 HH:mm。 */
const hm = (ts: Micros) => { const m = Math.floor(localParts(ts, 'US').microsOfDay / MICROS_PER_MINUTE); return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };
const relation = (day: TradingDay | undefined, wanted: TradingDay) => (day === undefined ? '沒有對應' : day < wanted ? '前一天' : day > wanted ? '後一天' : '同一天');

/** 數個數；種類太多的算「其他」。 */
function tally() {
  const counts = new Map<string, number>();
  return {
    add(key: string, n = 1) { const k = counts.has(key) || counts.size < MAX_KINDS ? key : '其他'; counts.set(k, (counts.get(k) ?? 0) + n); },
    get: (key: string) => counts.get(key) ?? 0,
    text: () => [...counts].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join('、') || '沒有',
    entries: () => Object.fromEntries([...counts].sort((a, b) => b[1] - a[1])),
  };
}

interface Minute { high: number; low: number; close: number; volume: number }
/** 訂著的那段時間收到的成交與買賣價。live 是轉接器的換算：回來的是算價格的那幾筆。 */
export function createUsTicks(days: MarketDays, now: () => Micros, live: (event: string, value: unknown) => { type: string } | undefined) {
  const conditions = tally();
  const sessions = tally();
  const steps = tally();
  const facts = { trades: 0, prices: 0, jumps: 0, sessionAgrees: 0, sessionDiffers: 0, badTime: 0, ahead: 0, books: 0, crossed: 0, emptyBooks: 0, decimals: 0 };
  const lags: number[] = [];
  const cumulative = new Map<string, number>();
  const last = new Map<InstrumentId, Trade>();
  const minutes = new Map<InstrumentId, Map<Micros, Minute>>();
  // 核心即時合成 1 分 K 的那一套：量用累計的差（零股不推）。
  const nothing = () => {};
  const bars = createBarSynthesizer({ priceDecimals: () => 4, partialTrades: true, days: () => days, events: { onBar: nothing, onLiveBar: nothing, onGap: nothing, onGapResolved: nothing } });
  const whole = (v: unknown) => (v === null || v === undefined ? '空' : typeof v === 'number' && Number.isInteger(v) && Math.abs(v) < 1e9 ? String(v) : '其他');
  const trade = (v: WireUsTick, value: unknown) => {
    facts.trades++;
    const label = sessionLabel(v.session);
    sessions.add(label);
    const got = live(SSE_US_TICK, value) as Trade | undefined;
    conditions.add(`${label}｜條件 ${whole(v.trade_cond)}｜盤外 ${whole(v.ext_trade_cond)}｜${v.odd_lot === true ? '零股' : '整股'}｜${v.updates_last === true ? '更新' : '不更新'}｜${got ? '算價格' : '不算'}`);
    const ts = usTime(v.exchange_datetime);
    if (ts === undefined) facts.badTime++;
    else {
      const lag = (now() - ts) / 1_000_000;
      if (lag < -1) facts.ahead++;
      if (lags.length < MAX_LAGS) lags.push(lag);
      if (days.at(ts)?.id === SESSION_IDS[label]) facts.sessionAgrees++; else facts.sessionDiffers++;
    }
    if (typeof v.price === 'string') facts.decimals = Math.max(facts.decimals, /^\d+\.(\d{1,12})$/.exec(v.price)?.[1]?.replace(/0+$/, '').length ?? 0);
    const before = cumulative.get(v.code);
    if (typeof v.total_volume !== 'number') steps.add('沒有累計量');
    else {
      if (before !== undefined) { const step = v.total_volume - before; steps.add(step < 0 ? '變小' : step === v.volume ? '剛好加這一筆' : step === 0 ? '沒有加' : step > v.volume ? '多加了（中間有沒送來的）' : '少加了'); }
      cumulative.set(v.code, v.total_volume);
    }
    if (!got) return;
    facts.prices++;
    const previous = last.get(got.instrument);
    if (previous && Math.abs(got.price - previous.price) > previous.price * JUMP) facts.jumps++;
    last.set(got.instrument, got);
    bars.trade(got);
    const of = minutes.get(got.instrument) ?? minutes.set(got.instrument, new Map()).get(got.instrument)!;
    const start = got.ts - (got.ts % MICROS_PER_MINUTE);
    const m = of.get(start);
    if (m) { m.high = Math.max(m.high, got.price); m.low = Math.min(m.low, got.price); m.close = got.price; m.volume += got.size; } else of.set(start, { high: got.price, low: got.price, close: got.price, volume: got.size });
  };
  const book = (v: WireUsBidAsk) => {
    facts.books++;
    const [bid, ask] = [Number(v.bid_price?.[0] ?? 0), Number(v.ask_price?.[0] ?? 0)];
    if (!(bid > 0) && !(ask > 0)) facts.emptyBooks++;
    if (bid > 0 && ask > 0 && bid > ask) facts.crossed++;
  };
  return {
    facts, conditions, sessions, steps, last, minutes, cumulative, bars,
    /** 開始收：核心那一套要知道是哪個交易日的。 */
    start(day: TradingDay, ids: readonly InstrumentId[]) { bars.reset(day); for (const id of ids) bars.liveStarted(id, now()); },
    lag: () => (lags.length ? `中位數 ${Math.round(median(lags) * 10) / 10}、最大 ${Math.round(lags.reduce((a, b) => Math.max(a, b)) * 10) / 10}` : '沒有資料'),
    add(event: SseEvent) {
      if (event.event !== SSE_US_TICK && event.event !== SSE_US_BIDASK) return;
      const value = JSON.parse(event.data) as WireUsTick & WireUsBidAsk | null;
      if (typeof value?.code !== 'string' || (value.code !== codeOf(MAIN) && value.code !== codeOf(OTHER))) return;
      if (event.event === SSE_US_TICK) trade(value, value); else book(value);
    },
  };
}

export interface UsCheck { lines: string[]; conditions: Record<string, number>; warnings: Record<string, number>; snapshotFields: string[]; stream: Pick<StreamSummary, 'skipped' | 'subscribed' | 'unsubscribed'> }

type RawBars = { datetime?: unknown; Session?: unknown; Volume?: unknown };

/**
 * 來源的歷史 1 分 K 裡正規盤最後一根的收盤，和換日後核心與畫面用的參考價是不是剛好一樣；順便量查商品資料要多久。
 * 那個參考價平常是快照推出來的前收，不是來源的 reference 欄位（adapters/sinopac/src/us.ts 的 usReference）。
 * 不一樣的再看是不是等於盤後第一根的開盤：收盤集合競價那一筆可能落在 16:00 那一根。一檔查一次商品資料、一次歷史 K。
 */
async function compareCloses(market: ReturnType<typeof createUsMarket>, symbols: readonly string[], days: MarketDays, now: () => Micros, say: (name: string, value: string | number) => void) {
  const minute = localParts(now(), 'TWSE').microsOfDay / MICROS_PER_MINUTE;
  if (minute >= 8 * 60 && minute < 14 * 60) { say('沒有比正規盤的收盤和參考價', '台股盤中歷史 K 的次數有限'); return; }
  const ids = CLOSES.filter((id) => symbols.includes(codeOf(id)));
  const asked = now();
  const details = await market.details(ids.map((instrument) => ({ instrument })));
  const took = now() - asked;
  if (!details.ok || !ids.length) { say('沒有比正規盤的收盤和參考價', ids.length ? '商品資料查不到' : '清單查不到'); return; }
  say('同時最多 8 檔，查幾檔商品資料（最後加一次快照）共幾毫秒', `${ids.length}、${Math.round(took / 1000)}`);
  const facts = { same: 0, cent: 0, more: 0, next: 0, missing: 0, failed: 0, noInfo: ids.length - details.value.days.length - (details.value.early?.length ?? 0) };
  for (const { instrument, referencePrice, tradingDay } of details.value.days) {
    const day = days.previous(tradingDay);
    const got = await market.historyBars({ instrument, interval: '1m', start: day, end: day });
    const bars = got.ok ? got.value.filter((b) => b.tradingDay === day) : [];
    // 流量用完時來源也回空的：和查不到算在一起，不當成那一分鐘沒有成交。
    if (!bars.length) { facts.failed++; continue; }
    const last = bars.filter((b) => days.at(b.start)?.id === 'regular').at(-1);
    // 最後一分鐘沒有成交的不比：那一根不是收盤。
    if (!last || days.at(last.start + MICROS_PER_MINUTE)?.id === 'regular') { facts.missing++; continue; }
    const off = Math.abs(last.close - referencePrice);
    if (off === 0) { facts.same++; continue; }
    if (off <= CENT) facts.cent++; else facts.more++;
    if (bars.find((b) => b.start === last.start + MICROS_PER_MINUTE)?.open === referencePrice) facts.next++;
  }
  say('正規盤最後一根的收盤和參考價剛好一樣、差一分錢以內、差更多的各幾檔', `${facts.same}、${facts.cent}、${facts.more}`);
  say('不一樣的裡面，盤後第一根的開盤剛好是參考價的幾檔', facts.next);
  say('沒有比的裡面，參考價還沒換、沒有參考價或商品資料、最後一分鐘沒有成交、歷史 K 查不到或是空的各幾檔', `${details.value.early?.length ?? 0}、${facts.noInfo}、${facts.missing}、${facts.failed}`);
}

/** 整個核對。skip 在要訂之前才問：回了原因就不訂，其餘照樣核對。 */
export async function checkUs(
  client: ShioajiClient, tap: (listener: ((event: SseEvent) => void) | undefined) => void, days: MarketDays,
  now: () => Micros, seconds: number, sleep: (ms: number) => Promise<void>, skip: () => string | undefined = () => undefined,
): Promise<UsCheck> {
  const warnings = tally();
  const lines: string[] = [];
  const say = (name: string, value: string | number) => { lines.push(`${name}：${value}`); };
  const market = createUsMarket({
    client, days, now, note: (list) => { for (const w of list) warnings.add(w.code); },
    failure: ({ error }) => ({ ok: false, error: { code: error.kind === 'http' && error.status === 404 ? 'unknownInstrument' : 'disconnected', message: '' } }),
  });
  const started = now();
  const today = days.current(started);
  const session = days.at(started);
  // 休市日也算得出「照平常是哪一段」，不能印成有盤。
  say('現在的時段', session && days.isOpen(session.tradingDay) ? `${session.id}（交易日 ${session.tradingDay}）` : `沒有盤（交易日 ${today}）`);

  // ---- 清單與商品資料 ----
  const list = await market.catalog();
  const symbols = list.ok ? list.value.map((e) => e.symbol) : [];
  say('清單查得到', yes(list.ok));
  say('清單有幾檔、代號有點的、有減號的', `${symbols.length}、${symbols.filter((s) => s.includes('.')).length}、${symbols.filter((s) => s.includes('-')).length}`);
  say('BRK.A 在清單裡', yes(list.ok ? symbols.includes('BRK.A') : undefined));
  const ids = [MAIN, OTHER, DOTTED];
  const details = await market.details(ids.map((instrument) => ({ instrument })));
  const known = details.ok ? details.value : { instruments: [], days: [], early: [] };
  say('商品資料查到幾檔（共 3 檔）', known.instruments.length);
  say('參考價已經是今天的幾檔、還沒換的幾檔', `${known.days.length}、${known.early?.length ?? 0}`);

  // ---- 快照 ----
  const entries = [MAIN, OTHER].flatMap((id) => market.entry(id) ?? []);
  const rawSnapshots = async () => {
    const got = entries.length ? await client.post<(WireUsSnapshot & { last_price?: number | null })[]>('/api/v1/data/snapshots', { contracts: entries.map((e) => ({ ...KIND, exchange: e.exchange, code: e.code })) }) : undefined;
    return got?.ok && Array.isArray(got.value) ? got.value : [];
  };
  const rows = await rawSnapshots();
  const row = rows.find((r) => r?.code === codeOf(MAIN));
  const entry = market.entry(MAIN);
  const info = entry && await client.get<WireUsInfo>(`/api/v1/data/contracts/${entry.code}/info`, { ...KIND, exchange: entry.exchange });
  if (row) {
    const ts = Math.floor(row.ts / 1000);
    say('快照寫的時段', sessionLabel(row.session));
    say('快照的時間離現在幾秒', Math.round((now() - ts) / 1_000_000));
    say('快照的交易日和我們算的一樣', yes(row.trade_date === (days.at(ts)?.tradingDay ?? today)));
    say('快照的開高低都是 0', yes(!(row.open > 0) && !(row.high > 0) && !(row.low > 0)));
    say('快照有盤外的價', yes(typeof row.ext_close === 'number' && row.ext_close > 0));
    say('快照的漲跌是 0', yes(row.change_price === 0));
  }
  if (info?.ok && row) {
    const { reference, reference_date: date } = info.value;
    say('參考價的日期是上一個交易日', yes(typeof date === 'string' ? date === days.previous(today) : undefined));
    const previousClose = row.open > 0 ? row.close - row.change_price : row.close;
    say('來源的參考價和快照推出來的前收一樣', yes(near(reference, previousClose, 0.0001)));
  }
  const converted = await market.snapshots([MAIN, OTHER]);
  say('換成標準快照的幾檔（共 2 檔）', converted.ok ? converted.value.length : '查不到');

  // ---- 歷史 1 分 K：日期是哪一種、收盤那一筆在哪一根 ----
  const day = days.previous(today);
  if (entry) {
    const got = await client.post<RawBars>('/api/v1/data/kbars', { contract: { ...KIND, exchange: entry.exchange, code: entry.code }, start: day, end: day, sessions: SESSIONS });
    const raw = got.ok && Array.isArray(got.value?.datetime) ? got.value : undefined;
    const times = (raw?.datetime as unknown[] | undefined)?.map((t) => usTime(t)) ?? [];
    say('上一個交易日的 1 分 K 幾根、時間看不懂的', raw ? `${times.length}、${times.filter((t) => t === undefined).length}` : '查不到');
    const by = { 美東日期: tally(), 交易日: tally(), 'UTC 日期': tally() };
    const labels = tally();
    const agrees = tally();
    const regular: { start: Micros; volume: number }[] = [];
    const post: { start: Micros; volume: number }[] = [];
    times.forEach((end, i) => {
      if (end === undefined) return;
      const start = end - MICROS_PER_MINUTE;
      const at = days.at(start);
      by.美東日期.add(relation(localParts(start, 'US').day, day));
      by.交易日.add(relation(at?.tradingDay, day));
      by['UTC 日期'].add(relation(new Date(start / 1000).toISOString().slice(0, 10), day));
      const label = sessionLabel(Array.isArray(raw!.Session) ? raw!.Session[i] : undefined);
      labels.add(label);
      agrees.add(at?.id === SESSION_IDS[label] ? '一樣' : `來源寫 ${label}、我們算 ${at?.id ?? '沒有盤'}`);
      const volume = Array.isArray(raw!.Volume) ? Number(raw!.Volume[i]) : NaN;
      if (label === 'Regular') regular.push({ start, volume }); else if (label === 'AfterHours') post.push({ start, volume });
    });
    if (times.length) {
      for (const [name, counts] of Object.entries(by)) say(`只查上一個交易日，回來的照${name}算`, counts.text());
      say('1 分 K 的時段', labels.text());
      say('1 分 K 的時段和我們算的', agrees.text());
      const known = times.filter((x) => x !== undefined);
      say('同一分鐘給兩根的有幾分鐘', known.length - new Set(known).size);
      const usual = median(regular.map((b) => b.volume));
      const last = regular.at(-1);
      if (last) {
        say('正規盤第一根、最後一根（美東，開始的時間）', `${hm(regular[0]!.start)}、${hm(last.start)}`);
        say('正規盤最後一根的量是平常的幾倍（收盤集合競價在這一根就會很大）', ratio(last.volume, usual));
        if (post[0]) say('盤後第一根的量是平常的幾倍', ratio(post[0].volume, usual));
      }
    }
  }

  // ---- 推播 ----
  const ticks = createUsTicks(days, now, market.live);
  const sub = (id: InstrumentId, kind: 'trade' | 'book') => ({ label: `${codeOf(id)}.${kind}`, body: market.subscribeBody(market.entry(id)!, kind) as Record<string, unknown> });
  const subs = [...(market.entry(MAIN) ? [sub(MAIN, 'trade'), sub(MAIN, 'book')] : []), ...(market.entry(OTHER) ? [sub(OTHER, 'trade')] : [])];
  ticks.start(today, [MAIN, OTHER]);
  const from = now();
  const stream = await probeQuotes(client, (listener) => tap(listener && ((event) => { listener(event); ticks.add(event); })), subs, new Map(), seconds, sleep, subs.length ? skip() : '商品資料查不到');
  const until = now();
  const { facts } = ticks;
  if (stream.skipped) say('沒有訂推播', stream.skipped);
  else {
    say('收到成交幾筆、算價格的幾筆、買賣價幾筆', `${facts.trades}、${facts.prices}、${facts.books}`);
    say('成交的時段', ticks.sessions.text());
    say('成交離現在幾秒', ticks.lag());
    say('時間看不懂的、比現在晚的', `${facts.badTime}、${facts.ahead}`);
    say('成交標的時段和照時間算的一樣、不一樣', `${facts.sessionAgrees}、${facts.sessionDiffers}`);
    say('成交價最多幾位小數', facts.decimals);
    say('累計量和上一筆比', ticks.steps.text());
    say('算價格的成交一次跳超過 0.5% 的', facts.jumps);
    say('買價高於賣價的、兩邊都空的', `${facts.crossed}、${facts.emptyBooks}`);
  }

  // ---- 推播和快照、歷史 K 對得起來嗎 ----
  const after = (await rawSnapshots()).find((r) => r?.code === codeOf(MAIN));
  const lastTrade = ticks.last.get(MAIN);
  if (after && lastTrade) {
    const price = lastTrade.price / 10_000;
    say('快照的 close、last_price、ext_close 和最後一筆成交一樣', [after.close, after.last_price, after.ext_close].map((v) => yes(near(v, price))).join('、'));
    say('快照的時間離最後一筆成交幾秒', Math.round((Math.floor(after.ts / 1000) - lastTrade.ts) / 1_000_000));
    say('推播的累計量是快照的幾倍', ratio(ticks.cumulative.get(codeOf(MAIN)) ?? 0, after.total_volume));
  }
  const opened = days.sessions(today);
  const history = await market.historyBars({ instrument: MAIN, interval: '1m', start: opened[0]!.opensOn, end: opened.at(-1)!.endsOn });
  const bars = history.ok ? history.value.filter((b) => b.tradingDay === today) : [];
  say('今天的 1 分 K 幾根', history.ok ? bars.length : '查不到');
  const volumeOf = (list: readonly Bar[]) => sum(list.map((b) => b.volume));
  if (after) {
    say('快照的累計量是今天正規盤 1 分 K 合計的幾倍', ratio(after.total_volume, volumeOf(bars.filter((b) => days.at(b.start)?.id === 'regular'))));
    say('快照的累計量是今天全部時段 1 分 K 合計的幾倍', ratio(after.total_volume, volumeOf(bars)));
  }
  // 盤後畫面的漲跌要和今天的收盤比：快照的 close 在盤後要停在收盤價，不能跟著盤外的成交動。
  const closing = after && days.regular(today).at(-1)!.end <= Math.floor(after.ts / 1000) ? bars.filter((b) => days.at(b.start)?.id === 'regular').at(-1) : undefined;
  // 歷史 K 還沒給到收盤那一分鐘時，最後一根不是收盤，不能比。
  if (after && closing) say('收盤後，快照的 close 和盤外的價剛好一樣', yes(after.ext_close ? after.close === after.ext_close : undefined));
  if (after && closing && days.at(closing.start + MICROS_PER_MINUTE)?.id === 'regular') say('收盤後，快照的 close 和今天正規盤最後一根的收盤', '收盤那一分鐘的 1 分 K 還沒有');
  else if (after && closing) {
    const off = Math.abs(Math.round(after.close * 10_000) - closing.close);
    say('收盤後，快照的 close 和今天正規盤最後一根的收盤', off === 0 ? '剛好一樣' : off <= CENT ? '差一分錢以內' : '差更多');
  }
  // 從頭到尾都訂著的那幾分鐘才比
  const mine = ticks.minutes.get(MAIN);
  const byStart = new Map(bars.map((b) => [b.start, b]));
  const same = { minutes: 0, missing: 0, high: 0, low: 0, close: 0 };
  let [mineVolume, theirVolume, builtVolume] = [0, 0, 0];
  const built = new Map(ticks.bars.bars(MAIN).map((b) => [b.start, b.volume]));
  for (const [start, m] of mine ?? []) {
    if (start < from || start + MICROS_PER_MINUTE > until) continue;
    const bar = byStart.get(start);
    if (!bar) { same.missing++; continue; }
    same.minutes++;
    if (bar.high === m.high) same.high++;
    if (bar.low === m.low) same.low++;
    if (bar.close === m.close) same.close++;
    mineVolume += m.volume;
    builtVolume += built.get(start) ?? 0;
    theirVolume += bar.volume;
  }
  say('整分鐘都收著、來源也有 1 分 K 的幾分鐘；來源還沒有的', `${same.minutes}；${same.missing}`);
  if (same.minutes) {
    say('其中最高、最低、收盤一樣的各幾分鐘', `${same.high}、${same.low}、${same.close}`);
    say('算價格的成交量合計是 1 分 K 的幾倍（零股不推，會少一點）', ratio(mineVolume, theirVolume));
    say('核心用累計量相減合成的 1 分 K，量是來源的幾倍', ratio(builtVolume, theirVolume));
  }
  await compareCloses(market, symbols, days, now, say);
  return { lines, conditions: ticks.conditions.entries(), warnings: warnings.entries(), snapshotFields: fieldsOf(row).fields, stream: { ...(stream.skipped ? { skipped: stream.skipped } : {}), subscribed: stream.subscribed, unsubscribed: stream.unsubscribed } };
}
