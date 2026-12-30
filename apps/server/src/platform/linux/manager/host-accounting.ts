// 這一台主機上的帳務檔（docs/tasks/linux-host.md 3.4〈備份〉、3.5）：做一份加密的給電腦、把電腦送來的合併進來。
// 管家自己不解密：每次開一個 istock-admin 子程序做（指令見 docs/tasks/results/accounting.md〈給控制面板的用法〉）。
// - 電腦的備份鑰匙每次由面板帶來，只經子程序的標準輸入交過去：不存、不寫進記錄、錯誤訊息、命令列與環境變數。
// - 放在硬碟上的一直是加密的，用完就刪。一次只做一件：主機的記憶體不多，解開時整份放在記憶體裡。
import { spawn } from 'node:child_process';
import { closeSync, createWriteStream, existsSync, fstatSync, mkdirSync, openSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ACCOUNTING_FOLDER, BACKED_UP_FILE, DATABASE_FILE, SEALED_MAX } from '../../../accounting/files.ts';
import { ActionError } from './action-error.ts';
import { parseObject, readUntrusted } from './files.ts';
import { SendFile } from './panel-actions.ts';
import type { Switch } from './switch.ts';

export interface HostAccounting {
  /** 有沒有帳務、上次備份到電腦是什麼時候（毫秒，沒有過是 null）；沒有帳務是 null。 */
  state(): { backedUp: number | null } | null;
  /** 做一份用這把鑰匙加密的，伺服器開著也可以。 */
  send(key: string, gone?: AbortSignal): Promise<SendFile>;
  /** 電腦收到、打開核對過了。 */
  done(): Promise<unknown>;
  /** 先收電腦送來的檔，放著等 merge。 */
  take(body: Readable): Promise<void>;
  /** 把收到的那一份合併進來；伺服器要停著。回 istock-admin accounting-import 的結果：是 ask 的話什麼都沒動，檔留著等再叫一次。
   *  gone：面板不等了，做到一半的子程序馬上結束（還沒存就等於沒做），不擋著接下來換資料、開伺服器。 */
  merge(key: string, same: readonly string[], allowed: () => boolean, gone?: AbortSignal): Promise<unknown>;
}

export interface HostAccountingOptions {
  dataDir: string;
  /** 保管處的鑰匙檔在哪個資料夾。 */
  keyDir: string;
  /** istock-admin 在哪裡（現在這一版的 admin-cli.ts）。 */
  cli: string;
  power: Pick<Switch, 'whileOff'>;
  /** 程式裝好了、資料也還原好了。 */
  usable(): boolean;
  /** 子程序最多做多久、送來的檔沒人要多久就刪（毫秒）。測試才改。 */
  limitMs?: number;
  keepMs?: number;
}

/** 收到還沒用、做好還沒送的放這裡。不能用帳務自己傳檔的那個資料夾：匯入的子程序一開就會清掉它。 */
export const PASSING_FOLDER = 'accounting-panel';

export function createHostAccounting({ dataDir, keyDir, cli, power, usable, limitMs = 10 * 60_000, keepMs = 15 * 60_000 }: HostAccountingOptions): HostAccounting {
  const own = join(dataDir, ACCOUNTING_FOLDER);
  const passing = join(dataDir, PASSING_FOLDER);
  const incoming = join(passing, 'in');
  let timer: NodeJS.Timeout | undefined;
  const clear = () => { clearTimeout(timer); rmSync(passing, { recursive: true, force: true }); };
  // 上次做到一半就斷電的。
  try { clear(); } catch { /* 用的時候再說 */ }

  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const mine = last.then(work, work);
    last = mine.catch(() => undefined);
    return mine;
  };
  const stopped = () => new ActionError('interrupted', '主機上的那一步中途停了：再試一次');
  const ready = () => { if (!usable()) throw new ActionError('not-now', '還在安裝或還原，好了再試'); };

  /** 跑一個 istock-admin 的指令，回它的 result。 */
  const admin = (args: readonly string[], key?: string, gone?: AbortSignal) => new Promise<unknown>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args, '--json', '--data-dir', dataDir, '--vault-key-dir', keyDir, ...(key === undefined ? [] : ['--key-stdin'])], { stdio: ['pipe', 'pipe', 'ignore'], timeout: limitMs, killSignal: 'SIGKILL', signal: gone });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => { chunks.push(chunk); });
    // 還沒讀就結束了：看它的結束代碼。
    child.stdin.on('error', () => undefined);
    child.stdin.end(key === undefined ? undefined : `${key}\n`);
    // 停下來的也走這裡：等它真的結束（下面的 close）才算完，不然下一件會和它搶資料夾。
    child.once('error', () => { if (!gone?.aborted || child.pid === undefined) reject(new ActionError('failed', '主機上處理帳務的程式開不起來')); });
    child.once('close', () => {
      const answer = parseObject(Buffer.concat(chunks).toString('utf8').trim().split('\n').at(-1));
      if (answer?.ok === true) resolve(answer.result);
      else if (typeof answer?.code === 'string' && typeof answer.error === 'string') reject(new ActionError(answer.code === 'running' ? 'server-on' : answer.code, answer.error));
      // 太久、主機正在停、記憶體不夠被結束。
      else reject(stopped());
    });
  });

  return {
    state() {
      let names: string[];
      try { names = readdirSync(own); } catch { return null; }
      // 帳務檔不見了、只剩前一晚的也算有。
      if (!names.some((name) => name.startsWith(DATABASE_FILE))) return null;
      const at = Number(readUntrusted(join(own, BACKED_UP_FILE), 100) ?? Number.NaN);
      return { backedUp: Number.isSafeInteger(at) && at > 0 ? at : null };
    },
    send: (key, gone) => inTurn(async () => {
      ready();
      const path = join(passing, 'out');
      mkdirSync(passing, { recursive: true, mode: 0o700 });
      rmSync(path, { force: true });
      try {
        await admin(['accounting-backup', path], key, gone);
        const fd = openSync(path, 'r');
        const { size } = fstatSync(fd);
        if (size <= SEALED_MAX) return new SendFile(fd, size);
        closeSync(fd);
        throw new ActionError('tooBig', `主機的帳務檔超過 ${SEALED_MAX / 1024 / 1024} MB，備份不了`);
        // 開好就刪：送完、送到一半斷線都不會留下。
      } finally { rmSync(path, { force: true }); rmSync(`${path}.part`, { force: true }); }
    }),
    done: () => inTurn(async () => { ready(); return admin(['accounting-backup-done']); }),
    take: (body) => inTurn(async () => {
      ready();
      clear();
      mkdirSync(passing, { recursive: true, mode: 0o700 });
      let size = 0;
      try {
        await pipeline(body, async function* limited(chunks: AsyncIterable<Buffer>) {
          for await (const chunk of chunks) {
            size += chunk.length;
            if (size > SEALED_MAX) throw new ActionError('tooBig', `檔案超過 ${SEALED_MAX / 1024 / 1024} MB，不收`);
            yield chunk;
          }
        }, createWriteStream(incoming, { fd: openSync(incoming, 'wx', 0o600) }));
      } catch (error) { clear(); throw error; }
      timer = setTimeout(() => { void inTurn(async () => { clear(); }); }, keepMs);
      timer.unref();
    }),
    merge: (key, same, allowed, gone) => inTurn(() => power.whileOff(async () => {
      let kept = false;
      try {
        ready();
        if (!allowed()) throw new ActionError('revoked', '這個控制面板被撤銷了');
        if (!existsSync(incoming)) throw new ActionError('interrupted', '還沒收到檔，或放太久刪掉了：從頭再來');
        const result = await admin(['accounting-import', incoming, ...(same.length ? ['--same', same.join(',')] : [])], key, gone);
        // 還要問使用者是不是同一個帳戶：答好了會再叫一次。
        kept = typeof result === 'object' && result !== null && 'ask' in result;
        return result;
      } finally { if (!kept) clear(); }
    })),
  };
}
