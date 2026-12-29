// 這台電腦上的那一份伺服器（Windows 服務）：開著沒、開、停、裝置，和要系統管理員身分才做得到的事。
// 伺服器的資料夾一般帳號讀不到（權限只給服務、SYSTEM、Administrators）：看資料、做資料包、放資料包、停著時撤銷裝置，
// 都合在一起用一次提高權限的動作做完（elevated.mjs），使用者只要按一次「是」。
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { powershellExe, system32 } from '../../apps/server/src/platform/windows/system.ts';
import { serviceDataDir } from '../start-server.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ADMIN_CLI = join(REPO, 'apps', 'server', 'src', 'admin-cli.ts');

const no = (code, error) => ({ ok: false, code, error });

/** 跑一個程式，不擋住別的事；回 { code, stdout }。 */
export function capture(file, args, { timeoutMs = 120_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd: REPO, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: timeoutMs });
    const chunks = [];
    child.stdout.on('data', (chunk) => { chunks.push(chunk); });
    const done = (code) => { resolve({ code: code ?? 1, stdout: Buffer.concat(chunks).toString('utf8') }); };
    child.once('error', () => { done(1); });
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

export function createLocal({ service, folder, env = process.env, run = capture, elevated = undefined }) {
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
    /** 早就撤銷了、不在清單裡的也算做到：istock-admin 對這兩種回失敗。 */
    revoke: async (id) => {
      if (await admin(['revoke', id]) !== undefined) return true;
      const list = await devices();
      return list !== undefined && !list.some((one) => one.id === id && !one.revoked);
    },
  };
}
