// 算交易分析的背景執行緒：帳務是別的執行緒讀好的（JSON 的位元組），行情自己唯讀打開 market.sqlite 讀，讀完就關。算好的留在這裡，一則一則回答畫面的查詢（answers.ts）；沒算成就結束。
// 錯誤只回種類，不回訊息：訊息可能帶代號。
import '../markets.ts';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import type { TradingFacts } from '@istock/accounting';
import { analyze } from '@istock/trade-analysis';
import { createAnswers } from './answers.ts';
import type { Answers } from './answers.ts';
import { buildInput, lastSeen, sameInstrument, traded } from './input.ts';
import { readMarketFacts } from './market-facts.ts';
import { booksThrough, summarizeAnalysis } from './status.ts';
import type { AnalysisStatus } from './status.ts';
import type { EventsMissing } from '../sources/exchange.ts';

export interface AnalysisJob { facts: ArrayBuffer; market: string; indexes: string[]; sources: AnalysisStatus['sources']; missing: EventsMissing; busyTimeoutMs: number }
/** market：算的時候用的行情的雜湊；算成了才有。 */
export type AnalysisReply = { ok: true; status: AnalysisStatus; market?: string } | { ok: false; code: string };
/** 算好之後問的：畫面的查詢（回 AnalysisReply 的 JSON），或那一天有沒有除息。 */
export type AnalysisAsk = { id: number } & ({ query: unknown } | { dividend: { account: string; instrument: string; day: string } });
export interface AnalysisAnswer { id: number; answer: string | boolean }

let answers: Answers | undefined;
let marketHash: string | undefined;

function run({ facts: bytes, market, indexes, sources: updated, missing, busyTimeoutMs }: AnalysisJob): AnalysisStatus {
  const read = JSON.parse(new TextDecoder().decode(bytes)) as TradingFacts;
  const booked = lastSeen(read);
  const facts = sameInstrument(read, booked);
  const sources = { ...updated, ...booksThrough(facts) };
  const all = traded(facts);
  if (!all) return { state: 'empty', sources };
  if (sources.prices === null || sources.actions === null || !existsSync(market)) return { state: 'notYet', sources };
  const db = new DatabaseSync(market, { readOnly: true });
  let input;
  let bars;
  try {
    db.exec(`PRAGMA busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
    const read = readMarketFacts(db, all.instruments, all.from, indexes, { through: sources.actions, missing, booked });
    bars = read.bars;
    input = buildInput(facts, read, [sources.prices, sources.actions]);
  } finally { db.close(); }
  if (!input) return { state: 'notYet', sources };
  const analysis = analyze(input);
  if (analysis.through === null) return { state: 'notYet', sources };
  // 一檔一檔加進去：全部排成一個字串要好幾十 MB。
  const hash = createHash('sha256').update(JSON.stringify([input.days, input.events, input.unknown, input.index]));
  // day 只是第幾個日子，是哪一天看大家共用的那張表。
  hash.update(JSON.stringify(bars.values().next().value?.days ?? []));
  for (const [id, list] of bars) hash.update(`${id} ${list.day.length}`).update(list.day).update(list.values);
  marketHash = hash.digest('hex');
  // 計算套件已經排成自己的樣子，算好的會留著，原料不用。
  bars.clear();
  answers = createAnswers(analysis, input, Object.fromEntries(facts.names.map((n) => [n.instrument, n.name])));
  return { state: 'ok', sources, through: analysis.through, ...summarizeAnalysis(facts, input.days, analysis) };
}

let reply: AnalysisReply;
try { const status = run(workerData as AnalysisJob); reply = { ok: true, status, ...(marketHash === undefined ? {} : { market: marketHash }) }; } catch (error) { reply = { ok: false, code: String((error as { code?: unknown }).code ?? (error as Error).name).replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) }; }
parentPort!.postMessage(reply);
if (answers) {
  const { answer, hasDividend } = answers;
  parentPort!.on('message', (ask: AnalysisAsk) => { parentPort!.postMessage({ id: ask.id, answer: 'query' in ask ? answer(ask.query) : hasDividend(ask.dividend.account, ask.dividend.instrument, ask.dividend.day) } satisfies AnalysisAnswer); });
}
