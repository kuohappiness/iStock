// Windows（第一階段：伺服器裝成 Windows 服務）。
import { win32 } from 'node:path';
import type { Platform } from '../types.ts';

export const windows: Platform = {
  name: 'windows',
  defaultDataDir(env) {
    const base = env.LOCALAPPDATA;
    if (!base || !win32.isAbsolute(base)) throw new Error('找不到 LOCALAPPDATA（用服務帳號跑時是那個帳號的資料夾）：用設定指定資料夾');
    return win32.join(base, 'iStock');
  },
  // NTFS 預設不分大小寫：比對前一律換成小寫、斜線統一成反斜線。
  pathKey: (path) => win32.normalize(path).toLowerCase(),
};
