// 台指期第 0 段（docs/tasks/taifex-futures.md）：行情權限的金鑰收不收得到期貨。只讀、只數數：
// - 商品檔：查期貨的清單，找台指期近月與次月（TXFR1、TXFR2）對應的月份代號（target_code，例如 TXFL6；訂閱要一起帶），
//   另外數清單裡有幾個台指期的月份代號。
// - 一檔的商品資料：TXFR1（查不到時改查它的月份代號）的 dataset 與欄位的名稱和型別（不回值）。
// - 歷史 K：最近 7 天 TXFR1 的 1 分 K 有幾根、第一根與最後一根的時間、每個小時各幾根（看有沒有夜盤），不回價格與量。
// - 推播：訂 TXFR1 的成交與五檔一段時間，數每種事件收到幾個、第一個事件的欄位名稱和型別，時間到退訂（失敗再送一次）。
// - 參考價、累計量、成交金額與成交的時間是不是轉接器以為的那樣（futures-facts.ts），只回一不一樣。
// 名稱、錯誤、分頁、K 棒與推播的數法在 probe-kit.ts（和 index-probe 共用）；價格、量一律不回，也不寫進 log。
import type { ShioajiClient } from '@istock/adapter-sinopac';
import { errorOf, fieldsOf, KNOWN_EXCHANGES, pageContracts, probeBarsOf, probeQuotes } from './probe-kit.ts';
import type { BarsSummary, Got, PagesSummary, ProbeError, SseEvent, StreamSummary as KitStream } from './probe-kit.ts';

export { errorOf, fieldsOf } from './probe-kit.ts';
export type { BarsSummary, ProbeError } from './probe-kit.ts';
/** 期貨的推播摘要：共用的摘要去掉 byKey（照第 0 段原本的形狀）。 */
export type StreamSummary = Omit<KitStream, 'byKey'>;

export const PROBE_CODES = ['TXFR1', 'TXFR2'] as const;
/** 推播看幾秒的上限（管理指令 admin-cli.ts 也照這個數字擋）。 */
export const FUTURES_PROBE_MAX_SECONDS = 300;
/** 期交所在 shioaji 的市場代碼。 */
const EXCHANGE = 'TAIFEX';
const MAX_MONTH_CODES = 24;
/** 台指期的月份代號：TXF 加月份字母（A～L 是 1～12 月）與年份（例如 TXFL6）。 */
const MONTH_CODE = /^TXF[A-L][0-9]$/;

export interface ContractsSummary extends PagesSummary {
  /** 找到的連續合約：月份代號（看起來不像月份代號的寫 other）與市場代碼。 */
  found: Record<string, { target: string | null; exchange: string }>;
  /** 清單裡的台指期月份代號（最多 24 個）與總數。 */
  monthCodes: string[];
  monthCount: number;
}

/** 一頁一頁查期貨的清單（照轉接器查股票清單的停法）。 */
export async function probeContracts(client: Pick<ShioajiClient, 'get'>): Promise<ContractsSummary> {
  const found: ContractsSummary['found'] = {};
  const monthCodes: string[] = [];
  let monthCount = 0;
  const pages = await pageContracts(client, 'FUT', (c) => {
    const row = c as { code?: unknown; target_code?: unknown; exchange?: unknown } | null;
    if (typeof row?.code !== 'string') return;
    if (MONTH_CODE.test(row.code)) {
      monthCount++;
      if (monthCodes.length < MAX_MONTH_CODES) monthCodes.push(row.code);
    }
    if (!(PROBE_CODES as readonly string[]).includes(row.code)) return;
    const target = typeof row.target_code === 'string' ? (MONTH_CODE.test(row.target_code) ? row.target_code : 'other') : null;
    const exchange = typeof row.exchange === 'string' && KNOWN_EXCHANGES.has(row.exchange) ? row.exchange : 'other';
    found[row.code] = { target, exchange };
  });
  return { ...pages, found, monthCodes: monthCodes.sort(), monthCount };
}

export interface InfoSummary { ok: boolean; code: string; error?: ProbeError; dataset?: string; fields: string[]; others: number }

async function infoOf(client: Pick<ShioajiClient, 'get'>, code: string): Promise<InfoSummary> {
  const got = await client.get<unknown>(`/api/v1/data/contracts/${code}/info`, { security_type: 'FUT', region: 'TW', exchange: EXCHANGE }) as Got<unknown>;
  if (!got.ok) return { ok: false, code, error: errorOf(got.error), fields: [], others: 0 };
  const dataset = (got.value as { dataset?: unknown } | null)?.dataset;
  return { ok: true, code, ...(typeof dataset === 'string' && /^[A-Z]{2}\/[A-Z]{2,5}$/.test(dataset) ? { dataset } : {}), ...fieldsOf(got.value) };
}

/** 一檔的商品資料：先查連續合約，查不到再查它的月份代號（錯誤留著第一次的）。 */
export async function probeInfo(client: Pick<ShioajiClient, 'get'>, code: string, target: string | null): Promise<InfoSummary> {
  const first = await infoOf(client, code);
  if (first.ok || !target || target === 'other') return first;
  const second = await infoOf(client, target);
  return second.ok ? { ...second, ...(first.error ? { error: first.error } : {}) } : first;
}

/** 歷史 1 分 K：只數根數與時間（datetime 是 K 棒結束的時間），不回價格與量。 */
export async function probeBars(client: Pick<ShioajiClient, 'post'>, code: string, target: string | null, start: string, end: string): Promise<BarsSummary> {
  const contract = { code, exchange: EXCHANGE, security_type: 'FUT', region: 'TW', ...(target && target !== 'other' ? { target_code: target } : {}) };
  return probeBarsOf(client, contract, start, end);
}

/**
 * 訂 TXFR1 的成交與五檔 seconds 秒，數收到的推播。結束時兩種都送退訂（逾時、例外時那邊可能已經訂上，
 * 被拒時也可能是前一次留下的），失敗再送一次。tap 收轉接器的原始事件；skip 給了就不訂，只回原因。
 */
export async function probeStream(
  client: Pick<ShioajiClient, 'post'>, tap: (listener: ((event: SseEvent) => void) | undefined) => void,
  code: string, target: string | null, seconds: number, sleep: (ms: number) => Promise<void>, skip?: string,
  /** 退訂前再問一次：轉接器這段時間也訂了就不退（退了會把它的一起退掉）。 */
  keep?: () => string | undefined,
): Promise<StreamSummary> {
  const withTarget = target && target !== 'other' ? target : undefined;
  const subs = (['Tick', 'BidAsk'] as const).map((quote) => ({
    label: quote,
    body: { code, exchange: EXCHANGE, security_type: 'FUT', quote_type: quote, intraday_odd: false, ...(withTarget ? { target_code: withTarget } : {}) },
  }));
  const codes = new Map([[code, code], ...(withTarget ? [[withTarget, withTarget] as [string, string]] : [])]);
  // 期貨的回覆照原本的形狀（不多出 byKey；獨立查核第 1 輪 8）
  const { byKey: _byKey, ...rest } = await probeQuotes(client, tap, subs, codes, seconds, sleep, skip, keep);
  return rest;
}
