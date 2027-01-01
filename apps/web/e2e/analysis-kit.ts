// 交易分析的端對端測試用的假伺服器：用計算套件的虛構交易（packages/trade-analysis 的 sample）算出報表，照 docs/tasks/trade-analysis.md 3.10 回答查詢。
// 真的伺服器還沒有這一段（第 3 段）。股名、代號、帳戶與交易全部是編的；代號一律 0000 開頭。
import type { WebSocketRoute } from 'playwright';
import type { AnalysisCommand, AnalysisCommandReject, AnalysisQuery, AnalysisReply, AnalysisReport, AnalysisSpan, AnalysisState, EpisodeDetail, FeePlan, InstrumentId, Mark, Received, ServerMessage } from '@istock/sdk';
import { analyze } from '../../../packages/trade-analysis/src/index.ts';
import type { Analysis, AnalysisInput, OpenLot, ShareEvent } from '../../../packages/trade-analysis/src/index.ts';
import { makeSample } from '../../../packages/trade-analysis/src/sample.ts';

const NAMES = ['雲峰科技', '海棠光電', '赤崁鋼鐵', '星河生技', '遠嶺航運', '東昇建設', '青嵐通訊', '金禾食品', '白樺電機', '曜石半導', '松濤金控', '翠湖觀光'];
/** 每個月買一次、沒賣過的那一檔：標成長期持有。 */
export const CORE = 'TWSE:000091' as InstrumentId;
/** 抱超過一年、沒賣過、還沒標的：系統建議標。 */
export const QUIET = 'TWSE:000092' as InstrumentId;
export const nameOf = (id: string): string => (id === CORE ? '寰島五十' : id === QUIET ? '高息精選' : NAMES[Number(id.slice(-2)) - 1] ?? id);

function makeInput(days: number): AnalysisInput {
  const { input } = makeSample({ seed: 7, days, instruments: 12, accounts: 2, activity: 0.055 });
  const bars = new Map(input.bars);
  const events: ShareEvent[] = [...input.events];
  const lots: OpenLot[] = [...input.openLots];
  const last = input.days.at(-1)!;
  for (const [k, id] of [CORE, QUIET].entries()) {
    const at = (i: number) => Math.round((60 + k * 15 + i * 0.035 + Math.sin(i / 19) * 4 + Math.sin(i / 5) * 1.2) * 100) / 100;
    bars.set(id, input.days.map((day, i) => ({ day, close: at(i), high: at(i) + 0.4, low: at(i) - 0.4 })));
    input.days.forEach((day, i) => {
      if (i > 0 && i % 120 === 0) events.push({ instrument: id, day, cash: 1.05, payDay: input.days[i + 20] ?? null, reference: at(i) });
      if (i >= 5 && (k === 0 ? i % 21 === 5 : i === 40)) lots.push({ account: 'sample-1', instrument: id, kind: 'cash', direction: 'long', tradeId: `core-${k}-${i}`, openDay: day, openPrice: at(i), quantity: k === 0 ? 1000 : 3000, fee: Math.max(20, Math.floor(at(i) * (k === 0 ? 1000 : 3000) * 0.001425)), tax: 0, asOf: last } as OpenLot);
    });
  }
  events.push({ instrument: CORE, day: next(last, 20), cash: 1.05, payDay: null });
  return { ...input, bars, events, openLots: lots };
}
const next = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** 比率四捨五入到小數第 4 位。 */
const short = (v: number): number => Math.round(v * 1e4) / 1e4;
const cents = (n: number): number => Math.round(n * 100) / 100;

/** 假的伺服器：狀態、查詢、存設定。同樣的 seed 每次都一樣。 */
export class FakeAnalysis {
  input: AnalysisInput;
  analysis: Analysis;
  revision = 1;
  /** 有新的還沒算（state.outdated）時，第一次有人問就叫。 */
  whenAsked: (() => void) | undefined;
  marks = new Map<string, Mark>([[CORE, 'long']]);
  received: Received[] = [];
  state: AnalysisState;
  /** 收到的每一則查詢與指令，照順序。 */
  asked: AnalysisQuery[] = [];
  commands: AnalysisCommand[] = [];
  /** 下一次查詢改回這個（用一次就沒了）。 */
  failNext: AnalysisReply | undefined;
  /** 下一次存設定改回這個，不存（用一次就沒了）。 */
  refuseNext: AnalysisCommandReject | undefined;
  /** 有的話，存設定等它好了才存、才回答（伺服器在排隊）。 */
  hold: Promise<void> | undefined;
  #push: (message: ServerMessage) => void = () => undefined;

  constructor(days = 740) {
    this.input = makeInput(days);
    this.analysis = this.#run();
    this.state = this.#state();
  }
  #run(): Analysis { return analyze({ ...this.input, marks: this.marks, received: this.received }); }
  #state(): AnalysisState {
    return {
      revision: `r${this.revision}`, computing: false, through: this.analysis.through as AnalysisState['through'], since: this.input.days[2]! as AnalysisState['since'], dividendsThrough: this.analysis.through as AnalysisState['through'],
      accounts: [{ accountRef: 'sample-1', broker: '示範證券一', at: null }, { accountRef: 'sample-2', broker: '示範證券二', at: null }], feePlans: [...(this.input.feePlans ?? [])] as FeePlan[],
    };
  }
  /** 重算、換新的一份，推給畫面。 */
  recompute(change: Partial<AnalysisState> = {}): void {
    this.analysis = this.#run();
    this.revision++;
    this.state = { ...this.#state(), ...change };
    this.send();
  }
  send(state: AnalysisState | null = this.state): void { this.#push({ type: 'analysis', state } as ServerMessage); }

  report(ask: Extract<AnalysisQuery, { kind: 'report' }>): AnalysisReport {
    const report = this.analysis.report({ selection: ask.selection, ...(ask.from ? { from: ask.from } : {}), ...(ask.to ? { to: ask.to } : {}) });
    const { days } = this.input;
    const listed = new Set(report.episodes.list.map((e) => e.id));
    const spans = report.from === null ? [] : this.analysis.units.filter((u) => (ask.selection === 'all' || u.mark === ask.selection) && !listed.has(u.id) && days[u.start]! <= report.to! && days[u.end]! >= report.from!).map((u): AnalysisSpan => {
      const closed = u.closed && days[u.end]! <= report.to!;
      const upto = days.findLastIndex((d) => d <= report.to!) - u.start + 1;
      const pnl = u.daily ? cents(u.daily.pnl.subarray(0, Math.max(0, upto)).reduce((n, v) => n + v, 0)) : null;
      const invested = u.daily ? Math.max(...u.daily.invested.subarray(0, Math.max(0, upto)), u.daily.open[0]! + u.daily.openCost[0]!) : 0;
      return { id: u.id, account: u.account, instrument: u.instrument as InstrumentId, direction: u.direction, dayTrade: u.kind === 'dayTrade', mark: u.mark, dust: u.kind === 'dust', open: days[u.start]! as AnalysisSpan['open'], close: (closed ? days[u.end]! : null) as AnalysisSpan['close'], pnl, rate: pnl !== null && invested > 0 ? pnl / invested : null, reason: u.reason };
    });
    let peak = 1;
    const drawdown = report.curve.own.map((c) => { if (c === null) return null; peak = Math.max(peak, 1 + c); return (1 + c) / peak - 1; });
    const names = Object.fromEntries([...this.input.bars.keys()].map((id) => [id, nameOf(id)]));
    const { list, ...episodes } = report.episodes;
    return JSON.parse(JSON.stringify({ report: { ...report, episodes: { ...episodes, list: list.map((e) => ({ ...e, trips: e.trips.length })) } }, spans, omitted: 0, drawdown, checks: this.analysis.checks, names, marks: Object.fromEntries(this.marks) })) as AnalysisReport;
  }
  episode(id: number): EpisodeDetail | null {
    const u = this.analysis.units[id];
    if (!u) return null;
    const { days } = this.input;
    const trades = u.lots.flatMap((l) => [
      ...(l.gift ? [] : [{ day: days[l.open]!, side: l.direction === 'long' ? 'buy' : 'sell', quantity: l.quantity, price: l.openAmount / l.quantity, fee: l.openFee - l.openRebate, tax: l.openTax, other: 0 }]),
      ...(l.close === null ? [] : [{ day: days[l.close]!, side: l.direction === 'long' ? 'sell' : 'buy', quantity: l.closeQuantity, price: l.closeAmount / l.closeQuantity, fee: l.closeFee - l.closeRebate, tax: l.closeTax, other: l.closeOther + l.interest + l.borrowFee }]),
    ]);
    // 同一天、同方向、同一個價的合成一筆
    const merged = [...Map.groupBy(trades, (t) => `${t.day}|${t.side}|${t.price}`).values()].map((g) => g.reduce((a, b) => ({ ...a, quantity: a.quantity + b.quantity, fee: a.fee + b.fee, tax: a.tax + b.tax, other: a.other + b.other }))).sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.side < b.side ? -1 : 1));
    const byDay = Map.groupBy(u.lots.flatMap((l) => l.dividends), (d) => d.day);
    const dividends = [...byDay].map(([day, list]) => ({ day, payDay: this.input.events.find((e) => e.instrument === u.instrument && e.day === day)?.payDay ?? null, amount: list.reduce((n, d) => n + d.amount, 0), received: list[0]!.received }));
    const list = this.analysis.report().episodes.list.find((e) => e.id === id)?.trips ?? [];
    const trips = list.map((t) => ({ ...t, from: days[t.from]!, to: days[t.to]! }));
    // 分割、減資、配股：那天以前的每一批各變幾股
    const own = this.input.events.filter((e) => e.instrument === u.instrument && ((e.ratio ?? 1) !== 1 || (e.stock ?? 0) > 0)).map((e) => ({ ...e, at: days.indexOf(e.day), times: (e.ratio ?? 1) * (1 + (e.stock ?? 0)) }));
    const changes = own.flatMap((e, i) => {
      const held = u.lots.filter((l) => l.open < e.at && (l.close === null || l.close >= e.at)).reduce((n, l) => n + l.quantity * own.slice(0, i).filter((x) => x.at > l.open).reduce((r, x) => r * x.times, 1), 0);
      return held ? [{ day: e.day, quantity: Math.round(held * (e.times - 1)), refund: (e.refund ?? 0) * held }] : [];
    });
    return JSON.parse(JSON.stringify({ trades: merged, dividends, changes, trips })) as EpisodeDetail;
  }
  answer(query: AnalysisQuery): AnalysisReply {
    this.asked.push(query);
    if (this.failNext) { const reply = this.failNext; this.failNext = undefined; return reply; }
    switch (query.kind) {
      case 'report': return { ok: true, value: this.report(query) };
      case 'episode': return { ok: true, value: this.episode(query.id) };
      case 'paths': return { ok: true, value: Object.fromEntries(query.ids.map((id) => [id, (this.analysis.path(id) ?? []).map(short)])) };
      case 'afterPaths': return { ok: true, value: Object.fromEntries(query.ids.flatMap((id) => { const p = this.analysis.afterPath(id); return p ? [[id, { own: p.own.map(short), market: p.market.map(short) }]] : []; })) };
      case 'priceChart': return { ok: true, value: this.analysis.priceChart(query.instrument) as never };
      case 'stopLoss': return { ok: true, value: this.analysis.stopLoss(query.limit, { ...(query.from ? { from: query.from } : {}), ...(query.to ? { to: query.to } : {}) }) };
    }
  }
  /** 存好先推帶著新設定的狀態、再回 ok，然後重算（和真的伺服器同一個順序）。 */
  #store(command: AnalysisCommand): void {
    if (command.op === 'mark') { if (command.mark === null) this.marks.delete(command.instrument); else this.marks.set(command.instrument, command.mark); }
    if (command.op === 'received') this.received = [...this.received.filter((r) => r.instrument !== command.received.instrument || r.day !== command.received.day || r.account !== command.received.account), command.received];
    if (command.op === 'feePlans') this.input = { ...this.input, feePlans: [...(this.input.feePlans ?? []).filter((p) => p.account !== command.account), ...command.plans.map((p) => ({ ...p, account: command.account }))] };
    if (command.op === 'removeReceived') this.received = this.received.filter((r) => r.instrument !== command.received.instrument || r.day !== command.received.day || r.account !== command.received.account);
    this.state = { ...this.state, computing: true, feePlans: [...(this.input.feePlans ?? [])] as FeePlan[] };
    this.send();
  }
  /** 接在一個頁面的 /ws 中間：交易分析的由這裡回，其他的照樣給真的伺服器。 */
  route(ws: WebSocketRoute): void {
    const upstream = ws.connectToServer();
    this.#push = (m) => { ws.send(JSON.stringify(m)); };
    upstream.onMessage((m) => { ws.send(m); if (typeof m === 'string' && m.startsWith('{"type":"hello"')) this.send(); });
    ws.onMessage((m) => {
      const message = typeof m === 'string' && m.includes('"analysis.') ? JSON.parse(m) as { type: string; id: number; opId: string; revision: string | null; query: AnalysisQuery; command: AnalysisCommand } : undefined;
      if (message?.type === 'analysis.query') {
        // 有新的、有人問才算：算好換一份，問的那一則回 stale
        if (this.state.outdated && this.whenAsked) { const then = this.whenAsked; this.whenAsked = undefined; then(); }
        const reply: AnalysisReply = message.revision === this.state.revision ? this.answer(message.query) : { ok: false, code: 'stale' };
        this.#push({ type: 'analysis.reply', id: message.id, reply });
      } else if (message?.type === 'analysis.command') {
        const store = () => {
          if (this.refuseNext) { this.#push({ type: 'analysis.result', opId: message.opId, result: { ok: false, code: this.refuseNext } }); this.refuseNext = undefined; return; }
          this.#store(message.command);
          this.#push({ type: 'analysis.result', opId: message.opId, result: { ok: true } });
          this.recompute();
        };
        this.commands.push(message.command);
        if (this.hold) void this.hold.then(store); else store();
      } else upstream.send(m);
    });
  }
}
