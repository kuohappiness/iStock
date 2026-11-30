// Linux（雲端開發與 CI）。保管處一律拒絕存真的帳密（第 4 段 4b 第 3 點）；「Linux 部署」之後才做，要明確的設定才打開。
import { posix } from 'node:path';
import type { Platform } from '../types.ts';

export const linux: Platform = {
  name: 'linux',
  defaultDataDir(env, home) {
    const xdg = env.XDG_DATA_HOME;
    // XDG 的規範：沒設、或不是完整路徑時當成沒設。
    if (xdg && posix.isAbsolute(xdg)) return posix.join(xdg, 'istock');
    if (!home || !posix.isAbsolute(home)) throw new Error('找不到家目錄：用設定指定資料夾');
    return posix.join(home, '.local', 'share', 'istock');
  },
  pathKey: (path) => posix.normalize(path),
};
