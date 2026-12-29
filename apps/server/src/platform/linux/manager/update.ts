// 換成新版（docs/tasks/linux-host.md 3.3〈更新〉）：伺服器照跑，先把新的那一版完整裝好；裝不好就丟掉，什麼都沒變。
// 真的換過去（停伺服器、備份、記下要用哪一版、重開容器）在 main.ts；換過去之後開不起來，由寫死的挑版本程式換回來。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { COMMIT, InstallError } from './install.ts';
import type { Supervisor } from './supervisor.ts';

export interface UpdateSource {
  /** 查最新版本與下載的網址（compose 檔的 ISTOCK_API、ISTOCK_TAR）。 */
  api: string;
  tar: string;
  ref: string;
}

async function get(url: string, accept: string, signal: AbortSignal): Promise<Buffer> {
  let status: number;
  let body: Buffer;
  try {
    const answer = await fetch(url, { headers: { Accept: accept, 'User-Agent': 'istock-host' }, signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]) });
    status = answer.status;
    body = Buffer.from(await answer.arrayBuffer());
  } catch (error) {
    const { name, cause } = error as Error & { cause?: { code?: string } };
    throw new InstallError(`連不上或下載到一半斷線（${cause?.code ?? name}）`);
  }
  if (status !== 200) throw new InstallError(`下載失敗：HTTP ${status}`);
  return body;
}

/** 最新的版本是哪一個提交。 */
export async function latestVersion({ api, ref }: UpdateSource, signal: AbortSignal): Promise<string> {
  if (COMMIT.test(ref)) return ref;
  const commit = (await get(`${api}/commits/${ref}`, 'application/vnd.github.sha', signal)).toString('utf8').trim();
  if (!COMMIT.test(commit)) throw new InstallError('查不到最新的版本');
  return commit;
}

/** 只留 keep 這幾版。 */
export function pruneVersions(folder: string, keep: readonly (string | undefined)[]): void {
  for (const name of readdirSync(folder)) if (!keep.includes(name)) rmSync(join(folder, name), { recursive: true, force: true });
}

/** 下載某一版的原始碼到 folder/<提交>；做到一半的不會叫這個名字。 */
export async function downloadVersion({ tar }: UpdateSource, commit: string, folder: string, signal: AbortSignal): Promise<string> {
  const dir = join(folder, commit);
  const temporary = join(folder, '.new');
  const archive = join(folder, '.new.tgz');
  for (const path of [dir, temporary]) rmSync(path, { recursive: true, force: true });
  mkdirSync(temporary, { recursive: true });
  try {
    writeFileSync(archive, await get(`${tar}/${commit}`, '*/*', signal));
    execFileSync('tar', ['-xzf', archive, '-C', temporary, '--strip-components=1', '--no-same-owner'], { stdio: ['ignore', 'ignore', 'pipe'] });
    // 寫死的啟動程式照這個路徑找管家：沒有的話換過去一定開不起來。
    if (!existsSync(join(temporary, 'apps/server/src/platform/linux/manager/main.ts'))) throw new InstallError('下載的這一版不能在這裡跑');
    renameSync(temporary, dir);
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true });
    // tar 的錯誤訊息很長、帶路徑，換成一句話。
    throw (error as { status?: unknown }).status === undefined ? error : new InstallError('下載的檔解不開，可能下載到一半斷線');
  } finally {
    rmSync(archive, { force: true });
  }
  return dir;
}

export interface ProveOptions {
  server: Pick<Supervisor, 'state' | 'crashes'>;
  /** 真的問伺服器一次：開好之後又卡住的，狀態看不出來。 */
  healthy(): Promise<boolean>;
  /** 開起來到能服務，最多等多久。 */
  startMs: number;
  /** 能服務之後，要這麼久沒有自己結束才算好。 */
  steadyMs: number;
  pollMs: number;
  signal: AbortSignal;
}

/** 新版的伺服器開不開得好：好了是 true，不行是 false；看到一半伺服器被停掉、管家要結束是 undefined（沒有結論）。 */
export async function proveServer({ server, healthy, startMs, steadyMs, pollMs, signal }: ProveOptions): Promise<boolean | undefined> {
  const crashes = server.crashes;
  const started = performance.now();
  let runningAt: number | undefined;
  let silent = 0;
  for (;;) {
    if (signal.aborted) return undefined;
    if (server.crashes > crashes) return false;
    const { state } = server;
    if (state === 'off' || state === 'stopping') return undefined;
    if (state === 'running') {
      runningAt ??= performance.now();
      if (performance.now() - runningAt >= steadyMs) {
        if (await healthy()) return true;
        // 可能剛好在忙：連續三次都不回答才算。
        if (++silent >= 3) return false;
      }
    } else if (performance.now() - started >= startMs) return false;
    await new Promise((resolve) => { setTimeout(resolve, pollMs); });
  }
}
