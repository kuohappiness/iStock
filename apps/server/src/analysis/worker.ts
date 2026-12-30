// 算交易分析的背景執行緒：帳務是別的執行緒讀好的（JSON 的位元組），行情自己唯讀打開 market.sqlite 讀。算完把結果送回去就結束。
// 錯誤只回種類，不回訊息：訊息可能帶代號。
import '../markets.ts';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import type { TradingFacts } from '@istock/accounting';
import { analyze } from '@istock/trade-analysis';
import { buildInput, lastSeen, sameInstrument, traded } from './input.ts';
import { readMarketFacts } from './market-facts.ts';
import { booksThrough, summarizeAnalysis } from './status.ts';
import type { AnalysisStatus } from './status.ts';
import type { EventsMissing } from '../sources/exchange.ts';

export interface AnalysisJob { facts: ArrayBuffer; market: string; indexes: string[]; sources: AnalysisStatus['sources']; missing: EventsMissing; busyTimeoutMs: number }
export type AnalysisReply = { ok: true; status: AnalysisStatus } | { ok: false; code: string };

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
  try {
    db.exec(`PRAGMA busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
    input = buildInput(facts, readMarketFacts(db, all.instruments, all.from, indexes, { through: sources.actions, missing, booked }), [sources.prices, sources.actions]);
  } finally { db.close(); }
  if (!input) return { state: 'notYet', sources };
  const analysis = analyze(input);
  if (analysis.through === null) return { state: 'notYet', sources };
  return { state: 'ok', sources, through: analysis.through, ...summarizeAnalysis(facts, input.days, analysis) };
}

let reply: AnalysisReply;
try { reply = { ok: true, status: run(workerData as AnalysisJob) }; } catch (error) { reply = { ok: false, code: String((error as { code?: unknown }).code ?? (error as Error).name).replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) }; }
parentPort!.postMessage(reply);
