// Windows 服務（第一階段）：程式放在只有伺服器的帳號讀得到的資料夾裡，權限跟著資料夾，不另外設。
import type { SinopacPlatform } from '../types.ts';

export const windows: SinopacPlatform = {
  target: 'win32-x64',
  makeExecutable() {},
};
