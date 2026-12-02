// 照執行的作業系統挑平台的實作；其他程式只引用這裡。不是 Windows 的一律當成 Linux（雲端與 CI）。
import { linux } from './linux/index.ts';
import { windows } from './windows/index.ts';
import type { SinopacPlatform } from './types.ts';

export type { Listener, ProcessInfo, SinopacPlatform } from './types.ts';
export { linux, windows };

export const currentPlatform = (): SinopacPlatform => (process.platform === 'win32' ? windows : linux);
