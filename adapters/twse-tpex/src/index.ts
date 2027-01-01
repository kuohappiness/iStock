// 證交所與櫃買中心的公開資料（istock.adapter-twse-tpex）的進入點（docs/tasks/twse-tpex-adapter.md）。
// 不是即時行情的來源：伺服器用 fetchOfficialEvents（events.ts）與 backfillDaily 接上，說明書的 create() 照樣拒絕。
import type { AdapterFactory } from '@istock/sdk';

export const adapter: AdapterFactory = {
  create() {
    throw new Error('公開資料的轉接器不是即時行情的來源：伺服器用 fetchOfficialEvents 接上');
  },
};

export { BlockedError, createSiteClient, MIN_GAP_MS, NetworkError, USER_AGENT } from './client.ts';
export type { FetchLike, Site, SiteClient, SiteRequest, SiteClientOptions, SiteState } from './client.ts';
export { EXCHANGE_SOURCE, fetchOfficialEvents, toCorporateActions, yearChunks } from './events.ts';
export type { ConvertResult, FetchEventsResult, ReportOutcome } from './events.ts';
export { FormatError, parseDate, parsePrice, parseReport, REPORTS, requestFor } from './parse.ts';
export type { EventKind, OfficialRow, Report, Venue } from './parse.ts';
export { backfillDaily, dailyBars, dailyRequest, EMPTY_STREAK_END, parseDaily, refetchDays } from './daily.ts';
export type { DailyCounts, DailyProgress, DailyRow, DailySink } from './daily.ts';
export { noticeDates, NOTICE_FEEDS, parseNotices } from './notices.ts';
export type { Notice, NoticeFeed, ParsedNotices } from './notices.ts';
export { ETF_PAYOUTS, FORECAST_TABLES, matchesReference, SHARE_TABLES, TOTAL_RETURN } from './shares.ts';
export type { ForecastTable, IndexDay, ShareBody, ShareRequest, ShareRow, ShareTable } from './shares.ts';
export { DELISTED_TABLES, listedSpans } from './delisted.ts';
export type { DelistedTable, Delisting, ListedSpan } from './delisted.ts';
