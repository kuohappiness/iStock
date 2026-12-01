// 永豐行情（istock.adapter-sinopac）的進入點（docs/tasks/skeleton.md 6a）。轉接器不直接連永豐：它連本機的 `shioaji` 程式（HTTP 與 SSE）。
// 第 6 段做到一半：轉接器本身還沒接上（接上之前建立時直接拒絕，伺服器不會以為有一個真的來源）。
import type { AdapterFactory } from '@istock/sdk';

export const adapter: AdapterFactory = {
  create() {
    throw new Error('永豐的轉接器還沒做完（骨架第 6 段）');
  },
};

export { ensureBinary, verifyBinary, zipMember } from './binary.ts';
export { SHIOAJI_PINS, SHIOAJI_VERSION } from './pins.ts';
export type { ShioajiPin, ShioajiTarget } from './pins.ts';
