// 面板拿得到的檔（docs/tasks/linux-host.md 3.3、3.4）：伺服器最近的 log、K 棒資料模組出的檔。只給名稱，不給路徑：
// 名稱要在列出來的裡面，資料夾是寫死的，不跟著捷徑走。
import { closeSync, constants, fstatSync, openSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ActionError } from './action-error.ts';
import { parseObject, readUntrusted } from './files.ts';
import { SendFile } from './panel-actions.ts';

const LOG = /^istock-\d{4}-\d{2}-\d{2}\.log$/;
const KBARS = /^kbars-[A-Za-z0-9._-]+\.sqlite$/;
/** 一年約幾十個檔，每個一兩百個字。 */
const MANIFEST_MAX = 4 * 1024 * 1024;

function open(folder: string, name: string): SendFile {
  let fd: number;
  try { fd = openSync(join(folder, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { throw new ActionError('no-file', '沒有這個檔'); }
  const stat = fstatSync(fd);
  if (stat.isFile()) return new SendFile(fd, stat.size);
  closeSync(fd);
  throw new ActionError('no-file', '沒有這個檔');
}

export function sharedFiles(dataDir: string) {
  const logs = join(dataDir, 'logs');
  const kbars = join(dataDir, 'kbars');
  const logNames = () => { try { return readdirSync(logs).filter((name) => LOG.test(name)).sort(); } catch { return []; } };
  const manifest = () => readUntrusted(join(kbars, 'manifest.json'), MANIFEST_MAX);
  /** manifest 列出來的檔名。 */
  const kbarNames = () => {
    const { full, updates, minute, dividends } = (parseObject(manifest()) ?? {}) as { full?: unknown; updates?: unknown; minute?: { files?: unknown }; dividends?: { files?: unknown } };
    const lists = [[full], updates, minute?.files, dividends?.files].filter((list) => Array.isArray(list)).flat() as unknown[];
    return lists.map((file) => (file as { name?: unknown } | undefined)?.name).filter((name): name is string => typeof name === 'string' && KBARS.test(name));
  };
  return {
    /** 有哪幾天的 log（伺服器自己只留 14 天，已經遮過）。 */
    logs: () => logNames(),
    log(name: string) { if (!logNames().includes(name)) throw new ActionError('no-file', '沒有這個檔'); return open(logs, name); },
    /** manifest.json 的原文：使用者的資料夾裡要放一模一樣的。還沒出過是 null。 */
    manifest: () => manifest() ?? null,
    kbar(name: string) { if (!kbarNames().includes(name)) throw new ActionError('no-file', '沒有這個檔'); return open(kbars, name); },
  };
}
