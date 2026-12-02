// Windows（基準機）。
import { join, win32 } from 'node:path';
import type { FinlabPlatform } from '../types.ts';

const root = (): string => process.env.SystemRoot ?? 'C:\\Windows';

export const windows: FinlabPlatform = {
  target: 'win32-x64',
  makeExecutable() { /* 靠資料夾的權限 */ },
  venvPython: (venvDir) => win32.join(venvDir, 'Scripts', 'python.exe'),
  // USERPROFILE 是 Python 在 Windows 上的家目錄（FinLab 的 ~/.finlab、~/finlab_db 都落在這裡，不落在服務帳號真的家目錄）。
  baseEnv: (homeDir) => ({
    SystemRoot: root(), TEMP: join(homeDir, 'temp'), TMP: join(homeDir, 'temp'),
    USERPROFILE: homeDir, APPDATA: join(homeDir, 'appdata'), LOCALAPPDATA: join(homeDir, 'localappdata'),
    HOMEDRIVE: homeDir.slice(0, 2), HOMEPATH: homeDir.slice(2) || '\\',
    PATH: `${win32.join(root(), 'System32')};${root()}`, PYTHONUTF8: '1',
  }),
};
