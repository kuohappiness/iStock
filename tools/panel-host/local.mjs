// 這台電腦上的那一份伺服器（Windows 服務）：開著沒、開、停、裝置，和要系統管理員身分才做得到的事。
// 伺服器的資料夾一般帳號讀不到（權限只給服務、SYSTEM、Administrators）：看資料、做資料包、放資料包、停著時撤銷裝置，
// 都合在一起用一次提高權限的動作做完（elevated.mjs），使用者只要按一次「是」。
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { newBackupKey, openUserVault, readBackupKey, recoveryCode, saveBackupKey } from '../../apps/server/src/admin/backup-key.ts';
import { AdminError } from '../../apps/server/src/admin/channel.ts';
import { currentPlatform } from '../../apps/server/src/platform/index.ts';
import { powershellExe, system32 } from '../../apps/server/src/platform/windows/system.ts';
import { serviceDataDir } from '../start-server.mjs';
import { stopped } from './client.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ADMIN_CLI = join(REPO, 'apps', 'server', 'src', 'admin-cli.ts');

const no = (code, error) => ({ ok: false, code, error });

/** 跑一個程式，不擋住別的事；回 { code, stdout }。input 從它的標準輸入給；signal 停下來時把它結束。 */
export function capture(file, args, { timeoutMs = 120_000, input, signal } = {}) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd: REPO, windowsHide: true, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'], timeout: timeoutMs, signal });
    // 還沒讀就結束了：看它的結束代碼。
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
    const chunks = [];
    child.stdout.on('data', (chunk) => { chunks.push(chunk); });
    const done = (code) => { resolve({ code: code ?? 1, stdout: Buffer.concat(chunks).toString('utf8') }); };
    // 自己停下來的等它真的結束：它還開著的檔，Windows 刪不掉。
    child.once('error', () => { if (!signal?.aborted || child.pid === undefined) done(1); });
    child.once('close', done);
  });
}

const STATES = { STOPPED: 'off', START_PENDING: 'starting', RUNNING: 'running', STOP_PENDING: 'stopping' };
/** `sc.exe query` 印的狀態；沒有這個服務是 'missing'，看不懂是 'unknown'。 */
export function serviceState({ code, stdout }) {
  if (code === 1060) return 'missing';
  const word = /:\s*\d+\s+([A-Z_]+)\s/g;
  for (const [, name] of stdout.matchAll(word)) if (Object.hasOwn(STATES, name)) return STATES[name];
  return 'unknown';
}

const quote = (text) => `'${text.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;
/** 提高權限的那個視窗要跑的指令（給 -EncodedCommand）；job 用 base64url 帶過去，不用再處理引號。 */
export function elevatedCommand(job, node = process.execPath) {
  const script = join(REPO, 'tools', 'panel-host', 'elevated.mjs');
  return Buffer.from(`& ${quote(node)} ${quote(script)} ${Buffer.from(JSON.stringify(job), 'utf8').toString('base64url')}; exit $LASTEXITCODE`, 'utf16le').toString('base64');
}

/** 這個 Windows 帳號放備份鑰匙的保管處（和 istock-admin accounting-backup-key 同一個檔）。 */
async function userVault() {
  const platform = currentPlatform();
  const file = platform.userVaultFile();
  if (!file) throw new AdminError('備份的鑰匙存在 Windows 的帳號裡，這個平台沒有地方存', 'key');
  mkdirSync(dirname(file), { recursive: true });
  return openUserVault(file, () => platform.createVault(file, { info() {}, warn() {} }), false);
}
/** 處理帳務檔最多多久：200 MB 解開、合併、核對。 */
const BOOKS_MS = 10 * 60_000;

export function createLocal({ service, folder, env = process.env, run = capture, elevated = undefined, vault = userVault }) {
  const dataDir = () => serviceDataDir(service, env);

  /** 跳出一次 Windows 的確認視窗，用系統管理員身分做 job。 */
  const elevate = elevated ?? (async (job) => {
    mkdirSync(folder, { recursive: true });
    const box = mkdtempSync(join(folder, 'work-'));
    try {
      const out = join(box, 'result.json');
      const inner = elevatedCommand({ ...job, service, dataDir: dataDir(), out });
      // 按「否」時 Start-Process 丟錯：和跑了但失敗分開。
      const { code } = await run(powershellExe(), ['-NoProfile', '-NonInteractive', '-Command',
        `try { $p = Start-Process -FilePath ${quote(powershellExe())} -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand','${inner}' } catch { exit 9 }; exit $p.ExitCode`],
      { timeoutMs: 10 * 60_000 });
      let answer;
      try { answer = JSON.parse(readFileSync(out, 'utf8')); } catch { /* 沒跑到、跑到一半結束 */ }
      if (typeof answer?.ok === 'boolean') return answer;
      return code === 9 ? no('declined', '沒有做：要在 Windows 的確認視窗按「是」') : no('no-answer', '這台電腦上的那一步中途停了，不知道做了沒');
    } finally { rmSync(box, { recursive: true, force: true }); }
  });

  const admin = async (args) => {
    const { code, stdout } = await run(process.execPath, [ADMIN_CLI, ...args, '--json', '--data-dir', dataDir()], { timeoutMs: 30_000 });
    try { return code === 0 ? JSON.parse(stdout.trim().split(/\r?\n/).at(-1)) : undefined; } catch { return undefined; }
  };

  /** 帳務的指令：鑰匙從標準輸入給，不放命令列。沒做成也看得到原因。 */
  const books = async (args, key, signal) => {
    if (signal?.aborted) return stopped(signal);
    const { stdout } = await run(process.execPath, [ADMIN_CLI, ...args, '--json', '--key-stdin', '--data-dir', dataDir()], { timeoutMs: BOOKS_MS, input: `${key}\n`, signal });
    try {
      const answer = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
      if (answer.ok === true) return { ok: true, result: answer.result };
      if (typeof answer.code === 'string' && typeof answer.error === 'string') return no(answer.code, answer.error);
    } catch { /* 沒印、印到一半 */ }
    return signal?.aborted ? stopped(signal) : no('interrupted', '這台電腦上處理帳務的那一步中途停了：再試一次');
  };

  /** 'running'、'off'、'starting'、'stopping'、'missing'、'unknown'。 */
  const state = async () => serviceState(await run(system32('sc.exe'), ['query', service], { timeoutMs: 10_000 }));

  /** 伺服器開著才問得到；問不到是 undefined。 */
  const devices = async () => { const list = await admin(['devices']); return Array.isArray(list) ? list : undefined; };

  return {
    state,
    /** 開起來、等伺服器回應；先查過服務的 Node 對不對（tools/start-server.mjs）。 */
    start: async () => {
      const go = async () => (await run(process.execPath, [join(REPO, 'tools', 'start-server.mjs'), '--service', service])).code === 0;
      if (await go()) return true;
      // 這個帳號沒有開這個服務的權限時，才跳確認視窗。
      return await state() === 'off' && (await elevate({ do: 'start' })).ok && go();
    },
    /** 停掉；盤中也停，要先問過使用者。 */
    stop: async () => (await run(process.execPath, [join(REPO, 'tools', 'stop-server.mjs'), '--service', service, '--yes'])).code === 0,
    elevate,
    devices,
    /** 這台電腦記成主機的備援了沒；問不到是 undefined。伺服器要開著。 */
    standby: async () => (await admin(['kbars-standby']))?.standby,
    /** 沒有換成、這台電腦照舊用：K 棒還是由它匯出與上傳（storage/standby.ts）。伺服器要開著。 */
    notStandby: async () => await admin(['kbars-standby', 'off']) !== undefined,
    /** 備份的鑰匙；create：還沒有就做一把。id 分得出是哪一把，看不出內容；code 是復原碼。 */
    backupKey: async (create = false) => {
      try {
        const kept = await vault();
        let key = readBackupKey(kept);
        if (!key && create) await saveBackupKey(kept, key = newBackupKey());
        if (!key) return no('no-key', '這台電腦還沒有備份的鑰匙');
        return { ok: true, result: { key: Buffer.from(key).toString('base64'), id: createHash('sha256').update('istock-backup-key\0').update(key).digest('hex').slice(0, 16), code: recoveryCode(key) } };
      } catch (error) { return error instanceof AdminError ? no(error.code ?? 'key', error.message) : no('key', `備份的鑰匙讀不出來（${error?.code ?? error?.name ?? '不明'}）`); }
    },
    /** 伺服器開著才問得到：有沒有帳務、合併之後還有沒有帳戶要確認；問不到是 undefined。 */
    books: async () => { const status = await admin(['accounting-status']); return status && { has: Boolean(status.file ?? status.dbError), confirm: status.confirm?.length > 0 }; },
    /** 給使用者自己在 PowerShell 跑的那一行。 */
    adminLine: (command) => `& ${quote(process.execPath)} ${quote(ADMIN_CLI)} ${command} --data-dir ${quote(dataDir())}`,
    sealBooks: (file, key, signal) => books(['accounting-backup', file], key, signal),
    /** after：上一份備份，核對時順便看它有的這一份是不是都有（lost 是少了幾筆）。 */
    checkBooks: (file, key, after, signal) => books(['accounting-check', file, ...(after ? ['--after', after] : [])], key, signal),
    mergeBooks: (file, key, same, signal) => books(['accounting-import', file, ...(same?.length ? ['--same', same.join(',')] : [])], key, signal),
    /** 早就撤銷了、不在清單裡的也算做到：istock-admin 對這兩種回失敗。 */
    revoke: async (id) => {
      if (await admin(['revoke', id]) !== undefined) return true;
      const list = await devices();
      return list !== undefined && !list.some((one) => one.id === id && !one.revoked);
    },
  };
}
