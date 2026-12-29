// 這一台主機上使用者的資料（docs/tasks/linux-host.md 3.5）：做資料包給另一台、收另一台的資料包、記得別台有多新。做的事在 storage/user-package.ts。
// 別台有比較新的就不開伺服器：舊的這一份改下去，兩邊的改動就合不起來了。要先放進新的資料包，或使用者說就用這一份。
import { closeSync, createWriteStream, fstatSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { generationOf, isGeneration } from '../../../storage/generation.ts';
import type { UserDataInfo } from '../../../storage/user-package.ts';
import { ActionError } from './action-error.ts';
import { parseObject, writeAtomic } from './files.ts';
import { SendFile } from './panel-actions.ts';
import type { Switch } from './switch.ts';

export interface HostData {
  /** 這一台與別台最新的是第幾代；自己的讀不出來是 null。 */
  state(): { generation: number | null; newest: number };
  /** 有多少東西、什麼時候改的；還沒有資料是 null。 */
  info(): Promise<UserDataInfo | null>;
  /** 聽到別台的資料是第幾代；回這一台是不是比較舊。 */
  heard(generation: number): boolean;
  /** 做一個資料包，伺服器開著也可以。 */
  send(): Promise<SendFile>;
  /** 收一個資料包放進來；伺服器要停著。discard：這一台或別台有比較新的也放進來。輪到它的時候 allowed 不是 true 就不做（送的面板被撤銷了）。 */
  take(body: Readable, discard: boolean, allowed: () => boolean): Promise<{ generation: number }>;
  /** 就用這一台的資料，放棄別台比較新的改動；伺服器要停著。 */
  keep(): Promise<{ generation: number }>;
}

export interface HostDataOptions {
  dataDir: string;
  /** 記「別台最新第幾代」的檔。 */
  file: string;
  power: Pick<Switch, 'guard' | 'whileOff'>;
  /** 現在為什麼不能換資料（還在安裝、還原，或另一台在用）；可以的話是 undefined。 */
  refusal(): ActionError | undefined;
  log(text: string): void;
}

/** 用到才載入：第一次安裝時外部套件還沒裝好。 */
const load = () => import('../../../storage/user-package.ts');

export function createHostData({ dataDir, file, power, refusal, log }: HostDataOptions): HostData {
  let newest = 0;
  try { const saved = parseObject(readFileSync(file, 'utf8'))?.newest; if (isGeneration(saved)) newest = saved; } catch { /* 還沒聽說過 */ }
  const state = () => {
    let generation: number | null = null;
    try { generation = generationOf(dataDir); } catch { /* 壞了：伺服器開的時候會說 */ }
    return { generation, newest };
  };
  const older = () => { const { generation } = state(); return generation !== null && generation < newest; };
  const heard = (generation: number) => {
    if (generation > newest) {
      newest = generation;
      // 記不進去也先照這個：重開之後面板會再說。
      try { writeAtomic(file, JSON.stringify({ newest })); } catch { log('記不進去另一台的資料是第幾代，可能空間滿了'); }
    }
    return older();
  };
  power.guard(() => {
    if (older()) throw new ActionError('old-data', '另一台的資料比較新：先把那一邊的資料放進來，或說就用這一台的（./istock use-this-data）');
  });

  const folder = join(dataDir, 'user-data-transfer');
  // 上次做到一半就斷電的。
  try { rmSync(folder, { recursive: true, force: true }); } catch { /* 用的時候再說 */ }
  let count = 0;
  const temporary = () => { mkdirSync(folder, { recursive: true }); return join(folder, `${++count}.sqlite`); };

  /** 換資料：輪到的時候才看能不能做，伺服器要關著。 */
  const change = async (work: () => Promise<number>, allowed = () => true) => {
    const generation = await power.whileOff(async () => {
      const refused = refusal();
      if (refused) throw refused;
      if (!allowed()) throw new ActionError('revoked', '這個控制面板被撤銷了');
      try { return await work(); } catch (error) {
        const { UserDataError } = await load();
        throw error instanceof UserDataError ? new ActionError(error.code === 'running' ? 'server-on' : error.code, error.message) : error;
      }
    });
    // 換回上一版時可能還原成更舊的資料：記得這一代，才看得出來。
    heard(generation);
    return { generation };
  };

  return {
    state,
    async info() { return (await load()).ownUserData(dataDir) ?? null; },
    heard,
    async send() {
      const { exportPackage, UserDataError } = await load();
      const path = temporary();
      try { await exportPackage(dataDir, path, Date.now()); } catch (error) { throw error instanceof UserDataError ? new ActionError(error.code, error.message) : error; }
      const fd = openSync(path, 'r');
      try {
        // 開好就刪：送完、送到一半斷線都不會留下。
        rmSync(path);
        return new SendFile(fd, fstatSync(fd).size);
      } catch (error) { closeSync(fd); throw error; }
    },
    async take(body, discard, allowed) {
      const { importPackage, PACKAGE_MAX } = await load();
      const path = temporary();
      try {
        let size = 0;
        // 先開好檔：第一段就太長時，才不會刪完之後又冒出一個。
        await pipeline(body, async function* limited(chunks: AsyncIterable<Buffer>) {
          for await (const chunk of chunks) {
            size += chunk.length;
            if (size > PACKAGE_MAX) throw new ActionError('not-package', '檔案太大，不是使用者資料包');
            yield chunk;
          }
        }, createWriteStream(path, { fd: openSync(path, 'wx') }));
        return await change(() => importPackage({ dataDir, file: path, newest, discard, now: Date.now() }), allowed);
      } finally { rmSync(path, { force: true }); }
    },
    keep: () => change(async () => (await load()).keepOwnUserData(dataDir, newest, Date.now())),
  };
}
