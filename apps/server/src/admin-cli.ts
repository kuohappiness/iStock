// istock-admin：同一台電腦上管伺服器的指令（docs/tasks/skeleton.md 4b 第 2 點）。
// 經管理通道連到正在跑的伺服器：先確認對方是真的伺服器（互相確認），才送任何東西。
// - 金鑰與私人網路的網址只從鍵盤或標準輸入讀（打字時不顯示），不放命令列參數、不讀環境變數：命令列會被別的程式與指令歷史看到。
// - 印出來的只有「通過、沒通過」、數字、裝置的代號與種類；配對碼只印在這裡（伺服器的 log 沒有）。不印路徑、網址、金鑰。
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
import { connectAdmin, NotServerError } from './admin/client.ts';
import { adminKeyFile } from './admin/channel.ts';
import { currentPlatform } from './platform/index.ts';
import { checkAdminDataDir } from './storage/data-dir.ts';
import type { FrameStats, PerfGroup } from '@istock/model';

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
  perf [--json]        裝置上傳的效能紀錄（每台最新的一份）：每種情況的次數、中位數、p95、最大值`;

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
      request = { cmd: command };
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
    const result = await client.call(request.cmd, request.args);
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
  if (command === 'status' && result && typeof result === 'object') {
    const labels: Record<string, string> = {
      mode: '行情', serving: '能不能服務', funnel: '轉送', privateHost: '私人網路的網址', devices: '配對的裝置',
      connections: '連著的裝置', tradingDay: '交易日', market: '市場', vault: '保管處', secrets: '保管處的金鑰',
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
  console.log(messages[command]?.(result as Record<string, unknown>) ?? '完成');
}

process.exitCode = await main();
