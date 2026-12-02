// Linux（雲端與 CI）。
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import type { FinlabPlatform } from '../types.ts';

export const linux: FinlabPlatform = {
  target: 'linux-x64',
  makeExecutable(path) { chmodSync(path, 0o700); },
  venvPython: (venvDir) => join(venvDir, 'bin', 'python'),
  baseEnv: (homeDir) => ({ HOME: homeDir, TMPDIR: join(homeDir, 'temp'), PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' }),
};
