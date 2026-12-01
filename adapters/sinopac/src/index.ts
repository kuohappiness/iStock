// 永豐行情（istock.adapter-sinopac）的進入點（docs/tasks/skeleton.md 6a）。轉接器不直接連永豐：它連本機的 `shioaji` 程式（HTTP 與 SSE）。
// 伺服器怎麼把金鑰交給它、怎麼啟動 `shioaji` 程序，第 8 段接真的來源時接上；接上之前用說明書建立時直接拒絕
// （伺服器不會以為有一個真的來源）。測試直接用 createSinopacAdapter 與 createShioajiClient。
import type { AdapterFactory } from '@istock/sdk';

export const adapter: AdapterFactory = {
  create() {
    throw new Error('永豐的轉接器要等第 8 段接上伺服器（金鑰與 shioaji 程序）才能從說明書建立');
  },
};

export { createSinopacAdapter, SNAPSHOT_MAX } from './adapter.ts';
export type { ModeCheck, SinopacAdapter, SinopacAdapterOptions } from './adapter.ts';
export { ensureBinary, verifyBinary, zipMember } from './binary.ts';
export { createShioajiClient } from './client.ts';
export type { ClientError, ClientResult, ShioajiClient, ShioajiClientOptions } from './client.ts';
export { SHIOAJI_PINS, SHIOAJI_VERSION } from './pins.ts';
export type { ShioajiPin, ShioajiTarget } from './pins.ts';
export { buildEnv, createShioajiProcess, SHIOAJI_ARGS } from './process.ts';
export type { ShioajiProcess, ShioajiProcessOptions, ShioajiState } from './process.ts';
export { ALLOWED, isAllowed } from './wire.ts';
