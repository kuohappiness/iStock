// FinLab（istock.adapter-finlab）的進入點（docs/tasks/finlab-adapter.md）：多年的日 K 與除權息、減資，給伺服器的歷史資料用。
// 不是即時行情的來源：伺服器用 createFinlabHistory（history.ts）接上，說明書的 create() 照樣拒絕。
import type { AdapterFactory } from '@istock/sdk';

export const adapter: AdapterFactory = {
  create() {
    throw new Error('FinLab 的轉接器要用 createFinlabHistory 建立（要保管處的憑證與 Python 子程序）');
  },
};

export { actionFromMessage, barsFromMessage, codeMap, FINLAB_SOURCE, toPrice } from './convert.ts';
export type { BarsResult, InstrumentRef } from './convert.ts';
export { createFinlabHistory, FINLAB_SECRETS, FINLAB_VENUES, STATUS_SETTING } from './history.ts';
export type { FinlabHistory, FinlabHistoryOptions, FinlabRunCounts, FinlabStatus, HistoryLogger, HistorySink } from './history.ts';
export { FINLAB_VERSION, PYTHON_VERSION, UV_PINS, UV_VERSION } from './pins.ts';
export type { UvPin, UvTarget } from './pins.ts';
export { currentPlatform as finlabPlatform, linux as finlabLinux, windows as finlabWindows } from './platform/index.ts';
export type { FinlabPlatform } from './platform/index.ts';
export { LINE_MAX, runHelper } from './runner.ts';
export type { HelperOutcome, RunHelperOptions } from './runner.ts';
export { ensureRuntime, runCommand, runtimePaths, runtimeStamp } from './runtime.ts';
export type { EnsureRuntimeOptions, RunCommand, RuntimeFailure, RuntimePaths, RuntimeResult } from './runtime.ts';
export { ensureUv, sha256, verifyUv, zipMember } from './wheel.ts';
export type { UvResult } from './wheel.ts';

/** istock_finlab.py 與鎖檔的位置（相對於這個檔）。 */
export const HELPER_SCRIPT = new URL('../python/istock_finlab.py', import.meta.url);
export const LOCK_FILE = new URL('../python/requirements.lock', import.meta.url);
