// istock-admin user-data…（docs/tasks/linux-host.md 3.5）：不經過管理通道，直接讀寫伺服器的資料夾，伺服器停著也能做。
// 控制面板用 --json：做好了印 {"ok":true,"result":…}，沒做成印 {"ok":false,"code":"…","error":"…"}、結束代碼 1。
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isGeneration } from '../storage/generation.ts';
import { exportPackage, importPackage, keepOwnUserData, ownUserData, readPackage, UserDataError } from '../storage/user-package.ts';
import type { UserDataInfo } from '../storage/user-package.ts';
import { checkUserDir, cloudSynced } from '../storage/user-dir.ts';

export interface UserDataFlags { json?: boolean | undefined; newest?: string | undefined; discard?: boolean | undefined }

const when = (ms: number | null) => (ms === null ? '—' : new Date(ms).toLocaleString('sv-SE'));
const describe = (info: UserDataInfo): string => [
  `第 ${info.generation} 代${info.exportedAt === null ? '' : `，${when(info.exportedAt)} 做的資料包`}；最後改過：${when(info.changedAt)}`,
  `自選股 ${info.groups} 組 ${info.instruments} 檔、備註 ${info.notes} 檔、提醒 ${info.alerts} 條、畫線 ${info.drawings} 條、設定 ${info.settings} 筆、自己標的休市日 ${info.closedDays} 天`,
].join('\n');

/** 做一個指令，回結束代碼；用法不對是 undefined。 */
export function userDataCommand(dataDir: string, command: string, rest: readonly string[], { json, newest, discard }: UserDataFlags): Promise<number> | undefined {
  const known = newest === undefined ? undefined : /^\d{1,10}$/.test(newest) ? Number(newest) : NaN;
  if ((known !== undefined && !isGeneration(known)) || (discard && command !== 'user-data-import') || rest.length > 1) return undefined;
  const now = Date.now();
  const file = rest[0] === undefined ? undefined : resolve(rest[0]);

  const work = async (): Promise<{ result: unknown; text: string }> => {
    if (command === 'user-data') {
      const info = file === undefined ? ownUserData(dataDir) : readPackage(file);
      return { result: info ?? null, text: info ? describe(info) : '這一台還沒有使用者的資料' };
    }
    if (command === 'user-data-export') {
      const folder = checkUserDir(dirname(file!), '自選股與畫線');
      if (!folder.ok) throw new Error(folder.reason);
      if (cloudSynced(folder.dir)) throw new Error('這個資料夾看起來會同步到雲端硬碟：換一個不會同步的資料夾');
      const info = exportPackage(dataDir, join(folder.dir, basename(file!)), now);
      return { result: info, text: `做好了\n${describe(info)}` };
    }
    // 打錯資料夾時不要在那裡建一份新的。
    if (!existsSync(dataDir)) throw new UserDataError('no-data', '找不到伺服器的資料夾');
    const generation = await (command === 'user-data-import'
      ? importPackage({ dataDir, file: file!, newest: known ?? 0, discard: discard === true, now })
      : keepOwnUserData(dataDir, known!, now));
    return { result: { generation }, text: `${command === 'user-data-import' ? '放進來了，原本的備份在伺服器資料夾的 backups' : '之後以這一台的為準'}；現在是第 ${generation} 代` };
  };

  const right = { 'user-data': known === undefined, 'user-data-export': file !== undefined && known === undefined, 'user-data-import': file !== undefined, 'user-data-keep': file === undefined && known !== undefined };
  if (!Object.hasOwn(right, command) || !right[command as keyof typeof right]) return undefined;
  return work().then(({ result, text }) => { console.log(json ? JSON.stringify({ ok: true, result }) : text); return 0; }, (error: unknown) => {
    const code = (error as { code?: unknown }).code;
    // 作業系統與 SQLite 的錯誤只說代碼：文字裡有路徑。
    const why = error instanceof UserDataError || code === undefined ? (error as Error).message : `沒有做成（${String(code)}）：這個帳號可能讀不到伺服器的資料夾`;
    if (json) console.log(JSON.stringify({ ok: false, code: error instanceof UserDataError ? error.code : 'failed', error: why })); else console.error(why);
    return 1;
  });
}
