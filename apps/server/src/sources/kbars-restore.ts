// 從自己的私人 repo 把 K 棒的檔拿回來（docs/tasks/linux-host.md 第 5 段）：換一台機器時，新的那一台先接上原本的那一份，才不會傳一份短的上去。
// 這裡只管下載與核對；寫進資料庫、換上 manifest 在 kbars.ts。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256File } from './kbars-mirror.ts';
import type { MirrorFile } from './kbars-mirror.ts';
import { PublishError } from './kbars-publish.ts';
import { removeFile } from '../storage/user-dir.ts';

/** 💡 這麼久一個位元組都沒有來就停。 */
const STALL_MS = 60_000;

/** 內容對的才算有。 */
const has = async (path: string, file: MirrorFile) => existsSync(path) && statSync(path).size === file.bytes && (await sha256File(path)) === file.sha256;

/**
 * 把一個檔拿到 folder，核對過大小與雜湊才用它的名稱。folder 或 already（以前就放好的地方）已經有對的就不再抓。回檔在哪裡。
 * 斷線、停掉時留下的半個檔下次重抓。open 要在 signal 停掉時丟錯誤。
 */
export async function fetchFile({ file, folder, already, open: source, stopping, stallMs = STALL_MS }: {
  file: MirrorFile; folder: string; already: string; open(name: string, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>>; stopping(): boolean; stallMs?: number;
}): Promise<string> {
  const target = join(folder, file.name);
  for (const path of [target, join(already, file.name)]) if (await has(path, file)) return path;
  const part = `${target}.part`;
  const got = await receive({ name: file.name, max: file.bytes, part, folder, open: source, stopping, stallMs });
  if (got.bytes !== file.bytes || got.sha256 !== file.sha256) { removeFile(part); throw new PublishError(`${file.name} 的內容和清單對不上：不收。可能是原本那一台傳到一半就停了：在那一台傳完再來一次（安裝說明第 17-3 步）`); }
  renameSync(part, target);
  return target;
}

/** 拿 repo 上現在的那一份，不和清單核對：內容自己驗得過的檔用（除權息公告）。回檔在哪裡與它的雜湊。 */
export async function fetchLatest({ name, max, folder, open: source, stopping, stallMs = STALL_MS }: {
  name: string; max: number; folder: string; open(name: string, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>>; stopping(): boolean; stallMs?: number;
}): Promise<{ path: string; sha256: string }> {
  const target = join(folder, name);
  const part = `${target}.part`;
  const { sha256 } = await receive({ name, max, part, folder, open: source, stopping, stallMs });
  renameSync(part, target);
  return { path: target, sha256 };
}

/** 抓到 part，邊抓邊算雜湊。 */
async function receive({ name, max, part, folder, open: source, stopping, stallMs }: {
  name: string; max: number; part: string; folder: string; open(name: string, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>>; stopping(): boolean; stallMs: number;
}): Promise<{ bytes: number; sha256: string }> {
  mkdirSync(folder, { recursive: true });
  removeFile(part);
  const stop = new AbortController();
  let timer = setTimeout(() => { stop.abort(); }, stallMs);
  const hash = createHash('sha256');
  let bytes = 0;
  const out = await open(part, 'wx');
  try {
    for await (const chunk of await source(name, stop.signal)) {
      clearTimeout(timer);
      timer = setTimeout(() => { stop.abort(); }, stallMs);
      if (stopping()) throw new PublishError('伺服器要關了');
      bytes += chunk.length;
      if (bytes > max) throw new PublishError(`${name} 比清單寫的大：不收`);
      hash.update(chunk);
      await out.write(chunk);
    }
    await out.sync();
  } catch (error) {
    // 斷線的錯誤文字可能有網址，不照抄。
    if (error instanceof PublishError || (error as { code?: string }).code === 'ENOSPC') throw error;
    throw new PublishError(`抓 ${name} 時斷線了`);
  } finally {
    clearTimeout(timer);
    stop.abort();
    await out.close();
  }
  return { bytes, sha256: hash.digest('hex') };
}
