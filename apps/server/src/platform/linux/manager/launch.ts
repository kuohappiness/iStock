// 要用哪一版（docs/tasks/linux-host.md 3.3〈更新〉）：/app/launch.json。寫死在 compose 檔的挑版本程式（installer/linux/start/istock.mjs）也讀寫它，
// 而且不跟著更新：欄位的意思不能改，只能加。
// - current：要用的那一版；previous：上一版。
// - trial：換了新版、還沒確定開得好時才有，是這一版開過幾次容器。挑版本的程式每次加一；已經開過兩次還在，就換回 previous。
// - unproven：伺服器還沒在這一版上開好過（換版時伺服器是關著的，之後才會知道）。
// - backup：換版前的備份叫什麼名字；rolledBack：剛換回來，舊版的管家要照它還原，做完就拿掉。換回來時別的欄位（boot）照留。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseObject, writeAtomic } from './files.ts';
import { COMMIT } from './install.ts';

export interface Launch {
  current: string;
  previous?: string;
  trial?: number;
  unproven?: true;
  backup?: string;
  /** 換版時主機是哪一次開機（bootId）：伺服器剛剛還在跑，同一次開機裡重開就不用再等、再對時鐘。 */
  boot?: string;
  rolledBack?: { from: string; backup?: string };
  /** 上一次換過去失敗的那一版與原因，給 status 看。 */
  failed?: string;
  failedWhy?: string;
}

const commit = (value: unknown): value is string => typeof value === 'string' && COMMIT.test(value);

/** 讀不到、看不懂是 undefined（第一次安裝還沒有這個檔）；看不懂的欄位當成沒有。 */
export function readLaunch(file: string): Launch | undefined {
  let text: string | undefined;
  try { text = readFileSync(file, 'utf8'); } catch { return undefined; }
  const saved = parseObject(text);
  if (!commit(saved?.current)) return undefined;
  const back = saved.rolledBack as { from?: unknown; backup?: unknown } | undefined;
  return {
    current: saved.current,
    ...(commit(saved.previous) ? { previous: saved.previous } : {}),
    ...(Number.isSafeInteger(saved.trial) ? { trial: saved.trial as number } : {}),
    ...(saved.unproven === true ? { unproven: true } : {}),
    ...(commit(saved.backup) ? { backup: saved.backup } : {}),
    ...(typeof saved.boot === 'string' ? { boot: saved.boot } : {}),
    ...(commit(back?.from) ? { rolledBack: { from: back.from, ...(commit(back.backup) ? { backup: back.backup } : {}) } } : {}),
    ...(commit(saved.failed) ? { failed: saved.failed } : {}),
    ...(typeof saved.failedWhy === 'string' ? { failedWhy: saved.failedWhy } : {}),
  };
}

/** 主機這一次開機的代號，重開機就不一樣；讀不到是 undefined。 */
export function bootId(): string | undefined {
  try { return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { return undefined; }
}

export const writeLaunch = (file: string, launch: Launch): void => writeAtomic(file, JSON.stringify(launch));

/** 新版開不好的原因：由開不好的那一版寫，換回來的那一版讀。放在另一個檔：挑版本的程式換回來時只留自己認得的欄位。 */
const gaveUpFile = (app: string) => join(app, 'gave-up.json');
export function writeGaveUp(app: string, version: string, why: string): void {
  // 記不進去只是少一句原因。
  try { writeAtomic(gaveUpFile(app), JSON.stringify({ version, why })); } catch { /* 空間滿了 */ }
}
export function readGaveUp(app: string, version: string): string | undefined {
  let saved;
  try { saved = parseObject(readFileSync(gaveUpFile(app), 'utf8')); } catch { return undefined; }
  return saved?.version === version && typeof saved.why === 'string' ? saved.why.slice(0, 200) : undefined;
}
