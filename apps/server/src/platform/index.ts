// 照執行的作業系統挑平台的實作；其他程式只引用這裡（docs/tasks/skeleton.md〈共同規則〉）。
// 不是 Windows 的一律當成 Linux（雲端與 CI）。
import { linux } from './linux/index.ts';
import { windows } from './windows/index.ts';
import type { Platform } from './types.ts';

export { createContainerDeployment } from './linux/container.ts';
export type { ContainerDeployment } from './linux/container.ts';

export type { DeviceSocket, KeyGate, KeyGateState, MeasurePlatform, Platform, ProcessSample, Sampler } from './types.ts';
export { linux, windows };

export const currentPlatform = (): Platform => (process.platform === 'win32' ? windows : linux);
