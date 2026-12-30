// Tiingo 的美股歷史日 K（istock.adapter-tiingo）的進入點（docs/tasks/us-stocks.md 第 4 段）。
// 不是即時行情的來源：伺服器用 createTiingoClient 與 parsePrices 接上（apps/server/src/sources/tiingo.ts），create() 照樣拒絕。
import type { AdapterFactory } from '@istock/sdk';

export const adapter: AdapterFactory = {
  create() {
    throw new Error('Tiingo 的轉接器不是即時行情的來源：伺服器用 createTiingoClient 接上');
  },
};

export { createTiingoClient, HOST, MAX_BYTES, tickerOf, TiingoError, USER_AGENT } from './client.ts';
export type { FailureKind, FetchLike, PricesResult, TiingoClient, TiingoClientOptions } from './client.ts';
export { CLOSE_TOLERANCE, differs, parsePrices, TIINGO_SOURCE } from './parse.ts';
export type { ParsedPrices } from './parse.ts';
