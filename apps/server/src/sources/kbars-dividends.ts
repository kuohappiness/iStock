// 除權息公告跟著 K 棒資料模組放進私人 repo（docs/tasks/twse-tpex-adapter.md 3.10）：來源只給前一天的，
// 換機器、market.sqlite 刪掉或重建之後，只有這一份拿得回來。
// - kbars/kbars-dividends.sqlite 一個檔、檔名不變；manifest 多一段選填的 dividends，formatVersion 不變：只讀 K 棒的程式不看這一段。
// - 只會變多：出檔之前先把上一次的檔、同步的資料夾裡那一份合回資料庫，再整份寫新的。
// - 檔自己驗得過（notices-db.ts 的 importNotices），所以和清單的雜湊對不上、但讀得懂的照收。
// - 上一次出的合不回來、又放在私人 repo：不出，等 kbars-restore 拿回來。壞掉的檔改名留著，不直接蓋掉。
import { existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { NOTICE_FILE_VERSION } from '../storage/notices-db.ts';
import type { NoticeDigest } from '../storage/notices-db.ts';
import type { Storage } from '../storage/storage.ts';
import { isFile } from '../storage/user-dir.ts';
import { removeFile, sha256File } from './kbars-mirror.ts';

export const DIVIDENDS_FILE = 'kbars-dividends.sqlite';
/** 一天約 50 KB；大過這個不會是我們的檔。 */
export const DIVIDENDS_MAX = 1024 ** 3;

export interface DividendsFile extends NoticeDigest { name: string; sha256: string; bytes: number }
/** manifest 的 dividends 那一段。 */
export interface DividendsSection { formatVersion: number; files: DividendsFile[] }

/** 給使用者看的錯誤。 */
export class DividendsError extends Error {}
export const NEWER = '除權息公告的檔比這版伺服器新：先更新伺服器';

/** 別處拿來的清單：這一段讀得懂（沒有這一段也算對）。 */
export const rightSection = (section: DividendsSection | undefined): boolean => section === undefined || (section.files.length <= 1 && section.files.every((f) => f.name === DIVIDENDS_FILE));
export const isNewer = (section: DividendsSection | undefined): boolean => (section?.formatVersion ?? 0) > NOTICE_FILE_VERSION;
/** 檔和清單寫的一模一樣。 */
export const intact = async (dir: string, file: DividendsFile): Promise<boolean> => {
  const path = join(dir, file.name);
  return existsSync(path) && statSync(path).size === file.bytes && (await sha256File(path)) === file.sha256;
};

/** 資料庫和上一次出的檔比：behind 是資料庫比較少（刪掉、重建過），due 是有還沒出的；一樣、或都還沒有公告是 undefined。 */
export async function dividendsState(storage: Storage, section: DividendsSection | undefined): Promise<'behind' | 'due' | undefined> {
  const digest = await storage.noticeDigest();
  const old = section?.files[0];
  if (digest.contentSha256 === old?.contentSha256 || (!old && !digest.days)) return undefined;
  return old && (digest.notices < old.notices || digest.days < old.days) ? 'behind' : 'due';
}

export interface DividendsResult {
  section?: DividendsSection;
  /** 從檔補回資料庫的則數。 */
  restored: number;
  /** 同步的資料夾裡那一份合不進來的原因：這次不能蓋掉它。 */
  mirror?: string;
}

/** 出檔；沒有新的、檔也好好的回 undefined。 */
export async function exportDividends({ storage, dir, section, fetchable, mirror, stamp }: {
  storage: Storage; dir: string; section: DividendsSection | undefined;
  /** 上一次出的在私人 repo 上有。 */
  fetchable: boolean;
  /** 同步的資料夾。 */
  mirror?: string | undefined;
  /** 檔名用的，不會重複就好。 */
  stamp: number;
}): Promise<DividendsResult | undefined> {
  const old = section?.files[0];
  const path = join(dir, DIVIDENDS_FILE);
  let restored = 0;
  const same = async () => !(await dividendsState(storage, section));
  /** 上一次出的都在資料庫裡了。 */
  let covered = !old || (await same());
  /** 把一份合進資料庫；讀不懂的改名留著。 */
  const take = async (folder: string) => {
    const r = await storage.importNotices(join(folder, DIVIDENDS_FILE));
    if (!r.ok) {
      if (r.reason === 'newer') throw new DividendsError(NEWER);
      return false;
    }
    restored += r.added;
    if (old && r.notices >= old.notices && r.days >= old.days) covered = true;
    return true;
  };
  const damaged = (folder: string) => { renameSync(join(folder, DIVIDENDS_FILE), join(folder, `kbars-dividends-damaged-${stamp}.sqlite`)); };

  const whole = old !== undefined && await intact(dir, old);
  const wasSame = await same();
  let bad = false;
  if (existsSync(path) && !(whole && wasSame)) bad = !(await take(dir));
  if (bad && !old) covered = false;
  // 資料夾裡的不是上一次出的那一份（重裝、換資料夾、別台放的）：可能比這裡多，不能直接蓋掉。
  // 看檔本身，不看記得放過什麼。那邊出錯只是這次不碰它，這裡照出、照上傳。
  let mirrorTrouble: { mirror?: string } = {};
  const copy = mirror && join(mirror, DIVIDENDS_FILE);
  try {
    if (mirror && copy && isFile(copy) && (!covered || (await sha256File(copy)) !== old?.sha256) && !(await take(mirror))) damaged(mirror);
  } catch (error) {
    mirrorTrouble = { mirror: error instanceof DividendsError ? error.message : '資料夾裡的除權息公告讀不到，這次沒有同步它' };
  }
  if (!covered && fetchable) throw new DividendsError('除權息公告的檔不見了或壞了，先不重出：跑 istock-admin kbars-restore 從私人 repo 拿回來');
  if (whole && (await same())) return wasSame && !restored && !mirrorTrouble.mirror ? undefined : { restored, ...mirrorTrouble };
  if (!(await storage.noticeDigest()).days) {
    if (old) throw new DividendsError('除權息公告的檔不見了，資料庫裡也沒有：等收到新的再出');
    return mirrorTrouble.mirror ? { restored, ...mirrorTrouble } : undefined;
  }
  if (bad) damaged(dir);

  mkdirSync(dir, { recursive: true });
  // 被強制結束時留下的，下次匯出會一起清掉（kbars.ts 的 STALE_EXPORT）。
  const tmp = join(dir, `.export-dividends-${stamp}.sqlite`);
  removeFile(tmp);
  try {
    const digest = await storage.exportNotices(tmp);
    const file: DividendsFile = { name: DIVIDENDS_FILE, sha256: await sha256File(tmp), bytes: statSync(tmp).size, ...digest };
    renameSync(tmp, path);
    return { section: { formatVersion: NOTICE_FILE_VERSION, files: [file] }, restored, ...mirrorTrouble };
  } catch (error) {
    removeFile(tmp);
    throw error;
  }
}
