// 從主機拿檔案到這台電腦：K 棒（使用者選的資料夾）與記錄檔（docs/tasks/linux-host.md 3.4）。
import { mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { checkMirrorDir, MirrorError, mirrorFiles } from '../../apps/server/src/sources/kbars-mirror.ts';

const no = (code, error) => ({ ok: false, code, error });
/** 一個檔最多多大：一個月的全市場 1 分 K 約 0.5 GB。 */
const KBAR_MAX = 4 * 1024 ** 3;
const LOG_MAX = 1024 ** 3;
const KBAR = /^kbars-[A-Za-z0-9._-]+\.sqlite$/;
const LOG = /^istock-\d{4}-\d{2}-\d{2}\.log$/;

/** manifest.json 列的檔；看不懂是 undefined。 */
export function filesOf(manifestJson) {
  let manifest;
  try { manifest = JSON.parse(manifestJson); } catch { return undefined; }
  if (manifest?.format !== 'istock-kbars' || !Array.isArray(manifest.updates)) return undefined;
  const minute = manifest.minute?.files ?? [];
  if (!Array.isArray(minute)) return undefined;
  const files = [...(manifest.full ? [manifest.full] : []), ...manifest.updates, ...minute];
  const right = files.every((file) => typeof file?.name === 'string' && KBAR.test(file.name) && /^[0-9a-f]{64}$/.test(file.sha256) && Number.isSafeInteger(file.bytes) && file.bytes >= 0 && file.bytes <= KBAR_MAX);
  // 同一個檔名列兩次：不知道哪一個是對的。
  if (!right || new Set(files.map((file) => file.name)).size !== files.length) return undefined;
  return { files: files.map(({ name, sha256, bytes }) => ({ name, sha256, bytes })), minute: minute.length > 0 };
}

/**
 * 同步 K 棒：只下載變動的，雜湊對了才換上去、最後才換 manifest，只刪自己放的（kbars-mirror.ts）。
 * previous 是上一次的 { dir, files }；回 { ok, result: { dir, files, copied, bytes, removed } }，沒做完時 result 裡的 files 也要記。
 * stop 在每個檔之前問一次：回 { code, error } 就不再抓下去。
 */
export async function syncKbars({ client, dir, previous, progress = () => {}, stop = () => undefined }) {
  const checked = checkMirrorDir(dir);
  if (!checked.ok) return no('bad-folder', checked.reason);
  const answer = await client.call('kbars');
  if (!answer.ok) return answer;
  if (answer.result === null) return no('no-kbars', '主機還沒有 K 棒的檔');
  const listed = typeof answer.result === 'string' ? filesOf(answer.result) : undefined;
  if (!listed) return no('bad-answer', '主機的 K 棒清單看不懂：主機或電腦的版本可能太舊');
  const known = previous?.dir === checked.dir ? previous.files : {};
  let bytes = 0;
  let copied = 0;
  let stopped;
  const src = async (file, temporary) => {
    // 斷線了就不一個一個等逾時；下次按再接著做。
    stopped ??= stop();
    if (stopped) throw new MirrorError(stopped.error);
    progress({ name: file.name, copied });
    const got = await client.download('kbar', { name: file.name }, temporary, file.bytes);
    if (!got.ok) {
      if (got.code !== 'no-file') stopped = got;
      throw new MirrorError(got.error);
    }
    bytes += file.bytes;
    copied++;
  };
  try {
    // manifest 沒有 1 分 K 那一段時，資料夾裡的 1 分 K 檔一個都不刪。
    const done = await mirrorFiles({ src, dest: checked.dir, files: listed.files, manifestJson: answer.result, known, ...(listed.minute ? {} : { keep: (name) => name.startsWith('kbars-1m-') }) });
    const result = { dir: checked.dir, files: done.failed.length ? { ...known, ...done.known } : done.known, copied: done.copied, bytes, removed: done.removed };
    return done.failed.length ? { ...no(stopped?.code ?? 'failed', `${done.failed.length} 個檔沒有同步成功：${done.failed[0]}`), result } : { ok: true, result };
  } catch (error) {
    return no('failed', error instanceof MirrorError ? error.message : `沒有同步成功（${error?.code ?? error?.name ?? '不明'}）`);
  }
}

/** 把主機最近 14 天的記錄檔拿到 folder：伺服器寫的時候就遮過金鑰。主機已經清掉的也跟著刪。 */
export async function fetchLogs({ client, folder }) {
  const answer = await client.call('logs');
  if (!answer.ok) return answer;
  if (!Array.isArray(answer.result) || !answer.result.every((name) => typeof name === 'string' && LOG.test(name))) return no('bad-answer', '主機的回答看不懂');
  try {
    mkdirSync(folder, { recursive: true });
    for (const name of answer.result) {
      const temporary = join(folder, `${name}.tmp`);
      rmSync(temporary, { force: true });
      const got = await client.download('log', { name }, temporary, LOG_MAX);
      // 換日的時候剛好被主機清掉。
      if (got.code === 'no-file') continue;
      if (!got.ok) return got;
      renameSync(temporary, join(folder, name));
    }
    for (const name of readdirSync(folder)) if (LOG.test(name) && !answer.result.includes(name)) rmSync(join(folder, name), { force: true });
  } catch (error) { return no('disk', `存不進這台電腦（${error?.code ?? '不明'}）`); }
  return { ok: true, result: { count: answer.result.length, folder } };
}
