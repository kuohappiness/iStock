// 更新的流程（docs/tasks/linux-host.md 3.3〈更新〉）：什麼時候不收、裝好才換、換之前備份；換回上一版之後的還原。每一步怎麼做在 update.ts、backup.ts。
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { backupUserData, restoreUserData, sameFormats } from './backup.ts';
import { bootId, readGaveUp } from './launch.ts';
import type { Launch } from './launch.ts';
import type { Switch } from './switch.ts';
import { downloadVersion, latestVersion, pruneVersions } from './update.ts';
import type { UpdateSource } from './update.ts';

export interface LaunchFile { get(): Launch | undefined; save(next: Launch): void }

export interface UpdaterOptions {
  /** 現在這一版。 */
  version: string;
  /** 程式區、資料區。 */
  app: string;
  data: string;
  source: UpdateSource;
  launch: LaunchFile;
  /** 這一版裝好了、資料也還原好了。 */
  ready(): boolean;
  /** 下載好的那一版裝到能用（install.ts）。 */
  install(dir: string, commit: string): Promise<void>;
  /** 現在是不是盤中。 */
  marketOpen(): Promise<boolean>;
  swap: Switch['swap'];
  log(text: string): void;
  signal: AbortSignal;
  /** 裝好之後隔多久才換：先讓問的人收到回答。 */
  answerMs: number;
}

/** 這次開機以來最後一次更新的結果：已經是最新的（to 是 null）、裝好要換過去了，或沒有成功的原因。 */
export type LastUpdate = { at: number; to: string | null } | { at: number; error: string };

export interface Updater {
  /** 正在更新到哪一步；沒有在更新是 undefined。 */
  readonly doing: string | undefined;
  readonly last: LastUpdate | undefined;
  /** 現在為什麼不能更新；可以的話是 undefined。 */
  refusal(): string | undefined;
  /** 裝好就回來，接著才換過去；已經是最新的 to 是 null。anytime：盤中也換。 */
  update(anytime: boolean): Promise<{ to: string | null }>;
}

const short = (commit: string) => commit.slice(0, 7);
const reason = (error: unknown) => (error instanceof Error ? error.message : '不明的錯誤');

export function createUpdater({ version, app, data, source, launch, ready, install, marketOpen, swap, log, signal, answerMs }: UpdaterOptions): Updater {
  const versions = join(app, 'versions');
  let doing: string | undefined;
  let last: LastUpdate | undefined;
  /** 這一版還沒確定開得好（換版時伺服器關著，一直沒開）：上一版才是好的，要換回來也是換回它，用它那時候的備份。 */
  const unsure = () => { const now = launch.get(); return now?.unproven && now.previous && now.backup ? { previous: now.previous, backup: now.backup } : undefined; };
  const keep = () => [version, unsure()?.previous];

  const change = (to: string) => {
    log(`換成 ${short(to)}`);
    swap((wasOn) => {
      const before = unsure();
      // 沿用更早那個好的版本時，資料多半沒變，但伺服器關著時也能撤銷裝置：格式沒變就重新備份，不拿撤銷之前的還原。
      const fresh = !before || sameFormats(data, before.backup);
      if (fresh) backupUserData(data, to, before?.backup);
      rmSync(join(app, 'cache'), { recursive: true, force: true });
      const boot = wasOn ? bootId() : undefined;
      launch.save({ current: to, previous: before?.previous ?? version, backup: fresh ? to : before.backup, ...(boot ? { boot } : {}), trial: 0, unproven: true });
    }).catch((error: unknown) => {
      doing = undefined;
      const said = `沒有換過去，現在這一版照跑：${reason(error)}`;
      last = { at: Date.now(), error: said };
      log(said);
    });
  };

  const refusal = () => {
    if (!ready()) return '還在安裝或還原，好了才能更新';
    if (doing) return '已經在更新了';
    if (launch.get()?.trial !== undefined) return '剛換的新版還在確定開不開得好，過幾分鐘再試';
    return undefined;
  };

  return {
    get doing() { return doing; },
    get last() { return last; },
    refusal,
    async update(anytime) {
      const refused = refusal();
      if (refused) throw new Error(refused);
      doing = '查最新的版本';
      try {
        const to = await latestVersion(source, signal);
        if (to === version) { doing = undefined; last = { at: Date.now(), to: null }; return { to: null }; }
        doing = `下載 ${short(to)}`;
        log(`更新：下載 ${short(to)}，現在這一版照跑`);
        pruneVersions(versions, keep());
        const dir = await downloadVersion(source, to, versions, signal);
        doing = `安裝 ${short(to)}`;
        await install(dir, to);
        // 按的時候還沒開盤，下載與打包要一段時間：裝好時已經開盤就不換。
        if (!anytime && await marketOpen()) throw new Error('裝好時已經開盤了，沒有換過去；收盤後再更新，或加 --yes');
        doing = `換成 ${short(to)}`;
        last = { at: Date.now(), to };
        setTimeout(() => { change(to); }, answerMs);
        return { to };
      } catch (error) {
        doing = undefined;
        pruneVersions(versions, keep());
        const said = `更新沒有成功，現在這一版照跑：${reason(error)}`;
        last = { at: Date.now(), error: said };
        log(said);
        throw new Error(said);
      }
    },
  };
}

/** 剛從開不好的新版換回來：資料的格式被它升級過的話，還原換版前的備份。還原不了就先不開伺服器、隔一陣子再試，原因交給 onProblem。 */
export async function finishRollback({ version, app, data, launch, log, signal, retryMs, onProblem }: Pick<UpdaterOptions, 'version' | 'app' | 'data' | 'launch' | 'log' | 'signal'> & { retryMs: number; onProblem(text: string | undefined): void }): Promise<void> {
  const back = launch.get()?.rolledBack;
  if (!back) return;
  const why = readGaveUp(app, back.from) ?? '管家自己壞掉，或主機剛好停電';
  log(`${short(back.from)} 沒有開好（${why}），換回 ${short(version)}`);
  // 先讓出空間：還原要放得下。這兩個都用不到了，刪不掉不擋。
  for (const path of [join(app, 'versions', back.from), join(app, 'cache')]) try { rmSync(path, { recursive: true, force: true }); } catch { /* 之後的更新會再清 */ }
  while (!signal.aborted) {
    try {
      const restored = back.backup ? restoreUserData(data, back.backup) : [];
      launch.save({ current: version, failed: back.from, failedWhy: why });
      log(restored.length ? `資料的格式被新版改過，用換版前的備份還原：${restored.join('、')}` : '資料的格式沒有被改過，照舊');
      onProblem(undefined);
      return;
    } catch (error) {
      const problem = `換回上一版時資料還原不了，先不開伺服器、過一陣子再試（${(error as { code?: string }).code ?? reason(error)}）`;
      log(problem);
      onProblem(problem);
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, retryMs);
      function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
      signal.addEventListener('abort', done, { once: true });
    });
  }
}
