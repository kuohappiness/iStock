// istock-admin：同一台電腦上管伺服器的指令（docs/tasks/skeleton.md 4b 第 2 點）。
// 經管理通道連到正在跑的伺服器：先確認對方是真的伺服器（互相確認），才送任何東西。
// - 金鑰與私人網路的網址只從鍵盤或標準輸入讀（打字時不顯示），不放命令列參數、不讀環境變數：命令列會被別的程式與指令歷史看到。
// - 印出來的只有「通過、沒通過」、數字、裝置的代號與種類；配對碼只印在這裡（伺服器的 log 沒有）。不印路徑、網址、金鑰。
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WINDOW } from './admin/secret-scan.ts';
import { scanUserSide } from './admin/user-scan.ts';
import { parseArgs } from 'node:util';
import { connectAdmin, NotServerError } from './admin/client.ts';
import { adminKeyFile } from './admin/channel.ts';
import { currentPlatform } from './platform/index.ts';
import { checkAdminDataDir } from './storage/data-dir.ts';
import type { FrameStats, PerfGroup } from '@istock/model';

/** repo 的根（check-secrets 掃它的工作樹）。 */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

interface PerfUpload { device: string; frameMs: number; switches: number; frames: FrameStats | null; summary: PerfGroup[] }

const USAGE = `用法：pnpm istock-admin <指令> [--data-dir <資料夾>]
  status               伺服器的狀態（能不能服務、配對了幾台、私人網路的網址設了沒）
  doctor               安全檢查：每一項印「通過、沒通過」
  pair                 產生配對碼（5 分鐘內有效、只能用一次）
  devices              配對過的裝置
  revoke <裝置代號>    撤銷一台裝置（馬上斷線）
  revoke-all           撤銷全部的裝置
  set-host             設定私人網路的網址（接著從鍵盤輸入，不顯示）
  clear-host           清掉私人網路的網址
  set-secret <名稱>    存一把金鑰進保管處（接著從鍵盤輸入，不顯示）
  secrets              保管處裡有哪些名稱（不印值）
  mark-closed <日期>   把某一天標成休市（YYYY-MM-DD）
  unmark-closed <日期> 取消休市的標記（標錯了的時候）
  perf [--json]        裝置上傳的效能紀錄（每台最新的一份）：每種情況的次數、中位數、p95、最大值
接永豐時（第 8 段；只印通過與否、數字、欄位的名稱與型別）：
  source               來源的狀態：等金鑰、shioaji 在跑或停了（為什麼結束的種類與錯誤代碼，不印原文）
  source-restart       再試一次：今天的重啟次數歸零、馬上啟動 shioaji（例如金鑰生效了）
  check-source         shioaji 的檢查（8-1）與資料夾的權限（8-3）
  check-secrets        找金鑰的片段：服務那邊與這個帳號這邊（repo、終端機的指令歷史、程序的命令列）（8-2）
  openapi              存下 shioaji 的介面說明，印它和轉接器以為的格式差在哪裡（握手）
  recording-summary <檔名>  錄下來的推播的摘要（欄位、型別、狀態的值、單位、時區、延遲）
  usage                來源報的今天的用量
  snapshot-cost        查一次全市場快照，印用掉多少流量（8-7）
  watch-top [檔數]     當天快照成交量最大的幾檔當量測用的自選股（預設 100；8-4）
  watch-status         訂到幾個、收到逐筆與五檔的有幾檔（8-4）
  compare-bars         即時合成的 1 分 K 和永豐的歷史 1 分 K 逐根比對（收盤後；8-5）。第一次開始，之後再打一次看結果
  resources [日期]     資源取樣的摘要（伺服器要加 --measure；量測、8-8）
FinLab 的多年日 K 與除權息（docs/tasks/finlab-adapter.md；不印憑證與股票代號）：
  finlab-login         登入 FinLab：在瀏覽器打開登入頁，登入後憑證直接存進保管處（畫面上不顯示）
  finlab-status        上次補資料的時間、結果、檔數、K 棒數、事件數、對不上的次數
  finlab-sync [full]   現在就補一次（full：從頭補齊）
  finlab-check-worst   上次從頭補齊時還原核對差最多的 20 檔與它們的事件（印股票代號；重開服務後要再 finlab-sync full）

證交所、櫃買中心的公開資料（docs/tasks/twse-tpex-adapter.md）：
  exchange-check [detail] [refresh]
                       抓官方的事件表，和 FinLab 的還原核對比，印各類的檔數（先跑 finlab-sync full；detail 印差最多的 30 檔的代號與日子，refresh 重抓）
  exchange-sync        現在就在背景補一次：官方的事件表與日 K（第一次約 3 小時；抓過的不再抓，重開接著抓；平常每天 18:00 後自動補）
  exchange-status      事件抓到哪天、日 K 補到哪裡、上次的結果、被擋的次數
  exchange-audit       官方沒有、我們有的事件分類數一數（不印代號）

K 棒資料模組（docs/tasks/twse-tpex-adapter.md 3.10；只收官方有或對得上官方的，檔裡沒有來源欄）：
  kbars-export [full]  在背景匯出到資料夾的 kbars/：full 是完整檔，不加是上次之後的更新檔（交易所的資料每天補完後也會自己出）
  kbars-import <檔> [sha256]
                       在背景匯入一個完整檔或更新檔（服務的帳號要讀得到那個檔；給 sha256 就先核對）
  kbars-publish [帳號/repo]
                       把還沒上傳的檔與 manifest 放上私人 repo（第一次給 repo；金鑰先用 set-secret github.kbars-token 存）；之後每次匯出完自己上傳
  kbars-status         匯出、匯入、上傳跑到哪裡，manifest（每個檔的版本、雜湊、大小、筆數）`;

// 用這台電腦的時區（sv-SE 的寫法是 YYYY-MM-DD HH:MM）。
const LOCAL = new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const fmtTime = (micros: unknown) => (typeof micros === 'number' ? LOCAL.format(new Date(micros / 1000)) : '—');

/** 讀一行輸入：終端機時不顯示打的字；標準輸入是導過來的時讀到第一個換行。 */
async function readHidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8').split(/\r?\n/)[0] ?? '';
  }
  process.stderr.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise((resolve, reject) => {
    let value = '';
    const done = (result: string | Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stderr.write('\n');
      if (result instanceof Error) reject(result); else resolve(result);
    };
    const onData = (data: Buffer) => {
      for (const ch of data.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return done(value);
        if (ch === '\u0003') return done(new Error('取消了'));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ allowPositionals: true, options: { 'data-dir': { type: 'string' }, json: { type: 'boolean' } } });
  } catch {
    console.error(USAGE);
    return 2;
  }
  const [command, ...rest] = parsed.positionals;
  if (!command) { console.error(USAGE); return 2; }

  const platform = currentPlatform();
  let dir: string;
  try {
    dir = parsed.values['data-dir'] ?? platform.defaultDataDir(process.env, homedir());
  } catch {
    console.error('找不到伺服器的資料夾：用 --data-dir 指定');
    return 2;
  }
  const checked = checkAdminDataDir(dir, platform);
  if (!checked.ok) { console.error(`資料夾不能用：${checked.reason}`); return 2; }

  let request: { cmd: string; args?: Record<string, unknown> };
  switch (command) {
    case 'status': case 'doctor': case 'pair': case 'devices': case 'revoke-all': case 'clear-host': case 'secrets': case 'perf':
    case 'source': case 'source-restart': case 'check-source': case 'check-secrets': case 'openapi': case 'usage': case 'snapshot-cost': case 'watch-status': case 'compare-bars':
    case 'finlab-status': case 'finlab-check-worst': case 'exchange-sync': case 'exchange-status': case 'exchange-audit': case 'kbars-status':
      request = { cmd: command };
      break;
    case 'exchange-check':
      if (rest.some((r) => r !== 'detail' && r !== 'refresh')) { console.error(USAGE); return 2; }
      request = { cmd: command, args: { detail: rest.includes('detail'), refresh: rest.includes('refresh') } };
      break;
    case 'kbars-export':
      if (rest.length > 1 || (rest[0] !== undefined && rest[0] !== 'full')) { console.error(USAGE); return 2; }
      request = { cmd: command, args: { full: rest[0] === 'full' } };
      break;
    case 'kbars-publish':
      if (rest.length > 1) { console.error(USAGE); return 2; }
      request = { cmd: command, args: rest[0] ? { repo: rest[0] } : {} };
      break;
    case 'kbars-import':
      if (rest.length < 1 || rest.length > 2 || (rest[1] !== undefined && !/^[0-9a-fA-F]{64}$/.test(rest[1]))) { console.error(USAGE); return 2; }
      request = { cmd: command, args: { path: resolve(rest[0]!), ...(rest[1] ? { sha256: rest[1] } : {}) } };
      break;
    case 'finlab-sync':
      if (rest.length > 1 || (rest[0] !== undefined && rest[0] !== 'full')) { console.error(USAGE); return 2; }
      request = { cmd: command, args: { full: rest[0] === 'full' } };
      break;
    case 'finlab-login':
      if (rest.length) { console.error(USAGE); return 2; }
      request = { cmd: 'finlab-login-start' };
      break;
    case 'recording-summary':
      if (!rest[0]) { console.error(USAGE); return 2; }
      request = { cmd: command, args: { name: rest[0] } };
      break;
    case 'watch-top':
      request = { cmd: command, args: rest[0] ? { n: Number(rest[0]) } : {} };
      break;
    case 'resources':
      request = { cmd: command, args: rest[0] ? { day: rest[0] } : {} };
      break;
    case 'revoke':
      if (!rest[0]) { console.error(USAGE); return 2; }
      request = { cmd: 'revoke', args: { id: rest[0] } };
      break;
    case 'mark-closed':
    case 'unmark-closed':
      if (!rest[0]) { console.error(USAGE); return 2; }
      request = { cmd: command, args: { day: rest[0] } };
      break;
    case 'set-host':
    case 'set-secret':
      // 值不准放在命令列（命令列會被別的程式與指令歷史看到）。
      if (command === 'set-host' ? rest.length > 0 : rest.length !== 1) { console.error(`${USAGE}\n（值不放在命令列：執行之後再輸入）`); return 2; }
      request = { cmd: command, args: command === 'set-secret' ? { name: rest[0] } : {} };
      break;
    default:
      console.error(USAGE);
      return 2;
  }

  let passcode: Buffer;
  try {
    passcode = Buffer.from(readFileSync(adminKeyFile(checked.dir), 'utf8').trim(), 'hex');
  } catch {
    console.error('伺服器沒在跑（找不到管理通道的通行碼），或這個帳號讀不到它');
    return 1;
  }
  if (passcode.length !== 32) { console.error('管理通道的通行碼看不懂：重開伺服器'); return 1; }

  let client;
  try {
    client = await connectAdmin(platform.adminEndpoint(checked.dir), passcode);
  } catch (error) {
    console.error(error instanceof NotServerError ? error.message : '連不上伺服器的管理通道');
    return 1;
  }
  try {
    // 先確認對方是真的伺服器，才讀要送的值。
    if (command === 'set-host') request.args = { host: await readHidden('私人網路的網址（不顯示）：') };
    if (command === 'set-secret') request.args = { ...request.args, value: await readHidden('金鑰的值（不顯示）：') };
    if (command === 'finlab-login') return await finlabLogin(client, platform);
    const result = await client.call(request.cmd, request.args);
    if (command === 'check-secrets') return await printSecrets(result as SecretsResult, platform, client);
    if (command === 'check-source') return printChecks([...(result as Check[]), ...unreadable(checked.dir)]);
    if (command === 'perf' && parsed.values.json) console.log(JSON.stringify(result));
    else print(command, result);
    return command === 'doctor' && Array.isArray(result) && result.some((r) => !(r as { ok: boolean }).ok) ? 1 : 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : '指令失敗');
    return 1;
  } finally {
    client.close();
  }
}

interface Check { name: string; ok: boolean; detail: string }

const LOGIN_RESULTS: Record<string, string> = {
  ok: 'FinLab 登入成功，憑證已經存進保管處',
  auth: 'FinLab 沒有登入成功（被拒絕或逾時）',
  timeout: '等太久，登入頁已經失效：再跑一次 finlab-login',
  package: 'FinLab 的套件回的格式和預期的不一樣（套件可能改版了）',
  network: '連不上 FinLab',
};

/** 登入 FinLab：伺服器開始登入、回登入網址，這裡用瀏覽器打開，再等伺服器說結果（憑證不經過這個視窗）。 */
async function finlabLogin(client: { call(cmd: string, args?: Record<string, unknown>): Promise<unknown> }, platform: { openUrl(url: string): boolean }): Promise<number> {
  const started = await client.call('finlab-login-start') as { url?: unknown };
  if (typeof started.url !== 'string') { console.error('伺服器沒有回登入網址'); return 1; }
  const opened = platform.openUrl(started.url);
  console.log(opened ? '已經在瀏覽器打開 FinLab 的登入頁，登入後回到這裡。' : '請把下面的網址貼到瀏覽器，登入後回到這裡：');
  console.log(started.url);
  console.log('等登入完成（最多 6 分鐘）…');
  const done = await client.call('finlab-login-wait') as { result?: unknown };
  const result = typeof done.result === 'string' ? done.result : 'other';
  console.log(LOGIN_RESULTS[result] ?? `沒有登入成功（${result}）`);
  return result === 'ok' ? 0 : 1;
}

function printChecks(checks: readonly Check[]): number {
  for (const r of checks) console.log(`${r.ok ? '通過' : '沒通過'}｜${r.name}${r.detail ? `｜${r.detail}` : ''}`);
  const failed = checks.filter((r) => !r.ok).length;
  console.log(failed ? `沒通過：${failed} 項` : `全部通過：${checks.length} 項`);
  return failed ? 1 : 0;
}

/** 8-3：用這個帳號（使用者的）讀伺服器的資料夾、保管處、shioaji 的資料夾、錄行情的資料夾，都要被拒絕。 */
function unreadable(dataDir: string): Check[] {
  const targets: [string, string, 'dir' | 'file'][] = [
    ['伺服器的資料夾', dataDir, 'dir'], ['保管處', join(dataDir, 'vault.json'), 'file'], ['shioaji 的資料夾', join(dataDir, 'shioaji'), 'dir'],
    ['錄行情的資料夾', join(REPO_ROOT, '.local', 'recordings'), 'dir'],
  ];
  return targets.map(([name, path, kind]) => {
    if (name === '錄行情的資料夾' && !existsSync(path)) return { name: `這個帳號讀不到${name}`, ok: true, detail: '還沒有' };
    try {
      if (kind === 'dir') readdirSync(path); else readFileSync(path);
      return { name: `這個帳號讀不到${name}`, ok: false, detail: '讀得到' };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return { name: `這個帳號讀不到${name}`, ok: code === 'EACCES' || code === 'EPERM', detail: code ?? '' };
    }
  });
}

interface SecretsResult { found: number; files: number; unread: number; window: number; serviceLog: boolean; hits?: { at: string; path: string; count: number }[]; unreadPaths?: { at: string; path: string }[] }

/**
 * 8-2：服務那邊的結果，加上這個帳號這邊的：把字段分批送給服務比對（金鑰不在這個程序裡）。印個數，服務那邊的另外印位置與相對路徑（不印內容）。
 * 讀不到的位置、一個檔都沒掃到、一個程序的命令列都沒讀到，都不算通過。
 */
async function printSecrets(server: SecretsResult, platform: ReturnType<typeof currentPlatform>, client: { call(cmd: string, args?: Record<string, unknown>): Promise<unknown> }): Promise<number> {
  if (server.window !== WINDOW) { console.error('伺服器與 istock-admin 的版本不一樣：重開伺服器'); return 1; }
  const user = await scanUserSide(REPO_ROOT, async (tokens) => ((await client.call('check-secrets-tokens', { tokens })) as { matches: number[] }).matches, platform.measure);
  console.log(`服務那邊：掃了 ${server.files} 個檔，找到 ${server.found} 處${server.unread ? `；${server.unread} 個位置讀不到` : ''}${server.serviceLog ? '' : '（沒給服務管理員的 log 資料夾）'}`);
  // 在哪裡：位置的名稱、底下的相對路徑與處數（不含內容）。
  for (const h of server.hits ?? []) console.log(`  找到｜${h.at}｜${h.path}｜${h.count} 處`);
  for (const u of server.unreadPaths ?? []) console.log(`  讀不到｜${u.at}｜${u.path}`);
  console.log(`這個帳號這邊：掃了 ${user.files} 個檔、${user.processes} 個程序的命令列，找到 ${user.found} 處${user.unread ? `；${user.unread} 個位置讀不到` : ''}`);
  const found = server.found + user.found;
  const unread = server.unread + user.unread;
  const empty = server.files === 0 || user.files === 0 || user.processes === 0;
  if (unread) console.log(`沒掃完：${unread} 個位置讀不到（不算通過）`);
  if (empty) console.log('沒掃完：有一邊一個檔或一個程序都沒讀到（不算通過）');
  const ok = found === 0 && unread === 0 && !empty;
  console.log(ok ? '通過：0 處' : found ? `沒通過：找到 ${found} 處` : '沒通過：沒掃完');
  return ok ? 0 : 1;
}

function print(command: string, result: unknown) {
  if (command === 'doctor' && Array.isArray(result)) {
    for (const r of result as { name: string; ok: boolean; detail: string }[]) console.log(`${r.ok ? '通過' : '沒通過'}｜${r.name}${r.detail ? `｜${r.detail}` : ''}`);
    const failed = (result as { ok: boolean }[]).filter((r) => !r.ok).length;
    console.log(failed ? `沒通過：${failed} 項` : `全部通過：${result.length} 項`);
    return;
  }
  if (command === 'pair') {
    const r = result as { code: string; expiresAt: number };
    console.log(`配對碼：${r.code}`);
    console.log(`在裝置上輸入；${fmtTime(r.expiresAt)} 前有效，只能用一次`);
    return;
  }
  if (command === 'devices' && Array.isArray(result)) {
    if (!result.length) { console.log('還沒有配對過的裝置'); return; }
    for (const d of result as { id: string; label: string; createdAt: number; lastSeenAt: number | null; revoked: boolean }[]) {
      console.log(`${d.id}｜${d.label}｜配對 ${fmtTime(d.createdAt)}｜最後連線 ${fmtTime(d.lastSeenAt)}${d.revoked ? '｜已撤銷' : ''}`);
    }
    return;
  }
  if (command === 'finlab-status' && result && typeof result === 'object') {
    const r = result as Record<string, unknown>;
    const c = (r.counts ?? {}) as Record<string, unknown>;
    const v = (r.versions ?? {}) as Record<string, unknown>;
    console.log(`憑證：${r.credentials ? '有' : '沒有（先跑 finlab-login）'}`);
    console.log(`正在跑：${r.running ?? '沒有'}`);
    console.log(`上次：${fmtTime(r.lastRunAt)}｜結果 ${r.lastResult ?? '—'}｜花 ${typeof r.durationMs === 'number' ? Math.round(r.durationMs / 1000) : '—'} 秒`);
    console.log(`上次成功：${fmtTime(r.lastSuccessAt)}｜資料到 ${r.lastDay ?? '—'}｜從頭補齊過：${r.fullDone ? '是' : '還沒'}`);
    console.log(`檔數 ${c.instruments ?? '—'}｜日 K ${c.bars ?? '—'} 根｜事件 ${c.events ?? '—'} 筆｜清單裡沒有的代號 ${c.unknownCodes ?? '—'} 個`);
    console.log(`沒收的（價格不在小數位數上、欄位壞掉）${c.offTick ?? '—'}｜FinLab 缺開高低的天數 ${c.skipped ?? '—'}`);
    if (typeof c.derivedEvents === 'number') console.log(`從 FinLab 還原價反推、事件表沒有的事件 ${c.derivedEvents} 筆`);
    console.log(`蓋掉伺服器自己存、又不一樣的日 K ${c.replacedBars ?? '—'} 根｜參考價對不上的事件 ${c.mismatchedEvents ?? '—'} 筆`);
    console.log(`核對還原：${c.checked ?? '—'} 檔，差超過 0.5% 的 ${c.checkFailed ?? '—'} 檔`);
    const d = c.checkDetail as Record<string, number> | undefined;
    if (d) console.log(`  差太多的：FinLab 沒調整 ${d.finlabFlat}｜方向相反 ${d.inverted}｜我們比較高 ${d.oursHigher}｜差 2% 內 ${d.under2pct}、10% 內 ${d.under10pct}、超過 10% ${d.over10pct}`);
    console.log(`版本：uv ${v.uv ?? '—'}｜Python ${v.python ?? '—'}｜finlab ${v.finlab ?? '—'}`);
    return;
  }
  if (command === 'exchange-status' && result && typeof result === 'object') {
    const r = result as { running: boolean; startedAt: number | null; finishedAt: number | null; counts: Record<string, unknown> | null; venues: Record<string, Record<string, unknown>>;
      lastResult?: string; lastSuccessAt?: number; eventsThrough?: string; events?: { rows: number; saved: number; mismatched: number; unknownCodes: number; offTick: number; failed: string[] } };
    console.log(`正在跑：${r.running ? '是' : '沒有'}｜開始 ${fmtTime(r.startedAt)}｜結束 ${fmtTime(r.finishedAt)}`);
    console.log(`上次的結果：${r.lastResult ?? '—'}｜上次成功 ${fmtTime(r.lastSuccessAt)}｜事件表抓到 ${r.eventsThrough ?? '—'}`);
    const e = r.events;
    if (e) console.log(`事件：官方 ${e.rows} 筆｜寫進去 ${e.saved}｜蓋掉伺服器自己看出來、參考價又不一樣的 ${e.mismatched}｜清單外 ${e.unknownCodes}｜看不懂 ${e.offTick}${e.failed.length ? `｜沒抓完：${e.failed.join('、')}` : ''}`);
    for (const [v, x] of Object.entries(r.venues)) {
      console.log(`${v}：抓過 ${x.days} 天（${x.from ?? '—'}～${x.to ?? '—'}）${x.reachedStart ? `｜到頭了（${x.reachedStart}）` : ''}${typeof x.requests === 'number' ? `｜這次開機送了 ${x.requests} 個請求、被擋 ${x.blocks} 次` : ''}`);
    }
    const c = r.counts;
    if (c) console.log(`上次：${c.days} 天（休市 ${c.emptyDays}）｜寫了 ${c.bars} 根｜和原本的不一樣而蓋掉 ${c.replaced} 根｜清單外 ${c.unknownCodes}｜看不懂 ${c.offTick}｜停下來的：${JSON.stringify(c.stopped)}`);
    return;
  }
  if (command === 'exchange-check' && result && typeof result === 'object') {
    printExchangeCheck(result as ExchangeCheckResult);
    return;
  }
  if (command === 'status' && result && typeof result === 'object') {
    const labels: Record<string, string> = {
      mode: '行情', serving: '能不能服務', funnel: '轉送', privateHost: '私人網路的網址', devices: '配對的裝置',
      connections: '連著的裝置', tradingDay: '交易日', market: '市場', instruments: '商品清單', queries: '向來源查詢', vault: '保管處', secrets: '保管處的金鑰',
    };
    for (const [key, value] of Object.entries(result)) {
      const shown = typeof value === 'boolean' ? (value ? '可以' : '不行') : typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value);
      console.log(`${labels[key] ?? key}：${shown}`);
    }
    return;
  }
  if (command === 'perf' && Array.isArray(result)) {
    if (!result.length) { console.log('還沒有裝置上傳效能紀錄'); return; }
    const ms = (v: number | undefined) => (v === undefined ? '—' : `${v.toFixed(1)}`);
    for (const r of result as PerfUpload[]) {
      console.log(`裝置 ${r.device}｜正常畫面間隔 ${ms(r.frameMs)} 毫秒｜切換 ${r.switches} 次${r.frames ? `｜掉格 ${r.frames.dropped}、最長一格 ${ms(r.frames.longestMs)} 毫秒` : ''}`);
      for (const g of r.summary) {
        const stat = (label: string, s: { count: number; median: number; p95: number; max: number } | null) => (s ? `${label} 中位數 ${ms(s.median)}、p95 ${ms(s.p95)}、最大 ${ms(s.max)}` : `${label} —`);
        console.log(`  ${g.key}｜${g.total} 次（沒畫完 ${(g.interruptedRatio * 100).toFixed(1)}%）｜${stat('價格', g.price)}｜${stat('K 線完整', g.chart)}｜趕上下一個畫面 ${g.nextFrameRatio === null ? '—' : `${(g.nextFrameRatio * 100).toFixed(1)}%`}`);
      }
    }
    return;
  }
  if (command === 'secrets') {
    const names = (result as { names: string[] }).names;
    console.log(names.length ? names.join('\n') : '保管處是空的');
    return;
  }
  const messages: Record<string, (r: Record<string, unknown>) => string> = {
    revoke: () => '撤銷了：那台裝置已經斷線',
    'revoke-all': (r) => `撤銷了 ${String(r.revoked)} 台`,
    'set-host': () => '存好了',
    'clear-host': () => '清掉了',
    'set-secret': () => '存好了',
    'mark-closed': () => '標好了',
    'unmark-closed': (r) => (r.unmarked ? '取消了' : '那一天本來就沒有標記'),
  };
  const message = messages[command];
  if (message) { console.log(message(result as Record<string, unknown>)); return; }
  // 第 8 段的指令：伺服器那邊就只回數字、欄位的名稱與型別，照 JSON 印。
  console.log(JSON.stringify(result, null, 2));
}

process.exitCode = await main();

interface ExchangeCheckResult {
  cached: boolean;
  reports: { report: string; result: string; rows: number; skipped: number }[];
  official: { rows: number; unknownCodes: number; offTick: number; duplicates: number };
  summary: Record<string, number>;
  verdicts?: { instrument: string; category: string; before: number; after: number; days: { tradingDay: string; what: string; ours: number; official: number }[] }[];
}

function printExchangeCheck(r: ExchangeCheckResult): void {
  const pct = (v: number) => `${(v * 100).toFixed(2)}%`;
  console.log(`官方的事件表${r.cached ? '（今天抓過的）' : ''}：`);
  for (const o of r.reports) console.log(`  ${o.report}：${o.result === 'ok' ? `${o.rows} 筆${o.skipped ? `，看不懂 ${o.skipped} 列` : ''}` : `沒抓完（${o.result}）`}`);
  console.log(`  清單裡沒有的 ${r.official.unknownCodes}｜不在小數位數上 ${r.official.offTick}｜同一天重複 ${r.official.duplicates}`);
  const s = r.summary;
  console.log(`和 FinLab 的還原核對：${s.checked} 檔，差超過 0.5% 的 ${s.failingBefore} 檔 → 換成官方的事件後 ${s.failingAfter} 檔`);
  console.log(`  換了就對 ${s.fixed}｜官方和我們一樣、還是對不上 ${s.same}｜不一樣、換了也對不上 ${s.differs}｜原本對、換了反而不對 ${s.broken}`);
  console.log(`  逐筆：官方有我們沒有 ${s.officialOnly}｜我們有官方沒有 ${s.oursOnly}｜參考價不同 ${s.priceDiffers}｜一樣 ${s.agree}`);
  for (const v of r.verdicts ?? []) {
    console.log(`${v.instrument}｜${v.category}｜差 ${pct(v.before)} → ${pct(v.after)}`);
    for (const d of v.days) console.log(`    ${d.tradingDay} ${d.what} 我們 ${d.ours.toFixed(4)} 官方 ${d.official.toFixed(4)}`);
  }
}
