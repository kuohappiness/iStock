// 永豐行情（istock.adapter-sinopac）的進入點（docs/tasks/skeleton.md 6a）。轉接器不直接連永豐：它連本機的 `shioaji` 程式（HTTP 與 SSE）。
// 伺服器用 createSinopacSource（source.ts）接上：金鑰從保管處拿、自己啟動 `shioaji` 程序（第 8 段）。
// 說明書的 create() 拿不到保管處，所以照樣拒絕（伺服器不經過它）。
import type { AdapterFactory } from '@istock/sdk';

export const adapter: AdapterFactory = {
  create() {
    throw new Error('永豐的轉接器要用 createSinopacSource 建立（要保管處的金鑰與 shioaji 程序）');
  },
};

export { ACCOUNTING_ALLOWED, ACCOUNTING_SECRETS, accountingDirs, cleanupAccounting, DEFAULT_ACCOUNTING_PORT, isAccountingAllowed, openAccountingSession } from './accounting.ts';
export type { AccountingOpenFailure, AccountingOpenResult, AccountingSession, AccountingSessionOptions } from './accounting.ts';
export { createSinopacAdapter, readHarness, SNAPSHOT_MAX, UNHEALTHY_MAX } from './adapter.ts';
export type { ModeCheck, SinopacAdapter, SinopacAdapterOptions } from './adapter.ts';
export { ensureBinary, verifyBinary, zipMember } from './binary.ts';
export { createShioajiClient, safeMessage } from './client.ts';
export type { ClientError, ClientResult, ShioajiClient, ShioajiClientOptions } from './client.ts';
export { inspectWatchlists, knownSchema, PROBE_ERROR_CODES, diffOpenApi, EXPECTED, otherPaths, responseFields } from './expected.ts';
export type { ApiDifference } from './expected.ts';
export { currentPlatform as sinopacPlatform } from './platform/index.ts';
export type { Listener, SinopacPlatform } from './platform/index.ts';
export { createSinopacSource, DEFAULT_SHIOAJI_PORT, LOGOUT_ARGS, proxyWouldIntercept, SINOPAC_SECRETS } from './source.ts';
export type { EnvReader, ListenerCheck, LogoutResult, SinopacSource, SinopacSourceOptions, SourceState } from './source.ts';
export { SHIOAJI_PINS, SHIOAJI_VERSION } from './pins.ts';
export type { ShioajiPin, ShioajiTarget } from './pins.ts';
export { buildEnv, createShioajiProcess, findDotEnv, SHIOAJI_ARGS } from './process.ts';
export type { ExitInfo, LaunchStep, ShioajiProcess, ShioajiProcessOptions, ShioajiState } from './process.ts';
export { ALLOWED, FUTURES, futuresReference, INDEXES, isAllowed, wireTime } from './wire.ts';
export type { FuturesEntry, IndexEntry } from './wire.ts';
export { createUsMarket, SSE_US_BIDASK, SSE_US_TICK, US_BATCH_MS, usTime } from './us.ts';
export type { UsMarket, WireUsBidAsk, WireUsInfo, WireUsSnapshot, WireUsTick } from './us.ts';
