// Linux（雲端與 CI；之後的 Linux 部署要明確的設定才打開，現在不寫）。
import { chmodSync } from 'node:fs';
import type { SinopacPlatform } from '../types.ts';

export const linux: SinopacPlatform = {
  target: 'linux-x64',
  makeExecutable(path) { chmodSync(path, 0o700); },
};
