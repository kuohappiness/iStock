// 在 istock 容器的終端機裡用的指令：./istock <指令>（管家每次啟動時把它寫在 /app，指到現在這一版）。
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { allowKeyTrial, closeKeysByUser, readKeyGate, TRIAL_MS } from '../key-gate.ts';
import { pairDevice } from './ask-server.ts';
import { askManager, CONTROL_SOCKET } from './control.ts';
import { parseLayout, versionDir } from './layout.ts';
import type { Layout } from './layout.ts';
import type { PanelInfo } from './panel-keys.ts';
import { TRIAL_SUMMARY } from './trial-data.ts';

const USAGE = `用法：./istock <指令>
  status          現在怎麼樣
  start           開伺服器
  stop            停伺服器（主機重開也維持關著）
  standby         待命：另一台在用時先停著，主機重開也維持
  summary         每天的摘要：記憶體、CPU、K 線多快、有沒有自己結束；加 --trial 看換成真的行情之前、試跑時的
  daily           一次看完：摘要、到價提醒多快、行情中斷、永豐的用量、全市場 1 分 K、帳務有沒有存到
  update          換成最新的版本；盤中會先問，加 --yes 不問
  pair            產生配對碼，用手機或電腦的瀏覽器打開印出來的網址輸入
  keys            這台主機准不准用真的券商金鑰；keys allow 准許驗一次下單鎖，keys close 關上
  panel           產生控制面板的配對碼，在電腦的控制面板輸入
  panels          配對過的控制面板
  revoke-panel <代號>  撤銷一個控制面板；寫 all 全部撤銷（電腦弄丟時用）
  use-this-data   用這一台的資料，放棄另一台比較新的改動（另一台壞了、拿不回來時用）；會先問，加 --yes 不問
  admin <指令>    伺服器的其他管理指令，不寫指令會列出全部`;

const STATES: Record<string, string> = { off: '關著', starting: '正在啟動', running: '開著', stopping: '正在停止', waiting: '自己結束了，等一下再開' };

const WANTS: Record<string, string> = { on: '自己開起來', off: '維持關著', standby: '維持待命（關著）' };

async function status(layout: Layout): Promise<void> {
  const now = await askManager(CONTROL_SOCKET, 'status') as { version: string; ready: boolean; want: string; server: string; since: number | null; crashes: number; hold: string | null; updating: string | null; problem: string | null; unproven: boolean; failed: string | null; failedWhy: string | null; inUse: boolean; generation: number | null; newest: number; supportEnds: string | null; supportEndsSoon: boolean; source: string };
  console.log(`版本：${now.version.slice(0, 7)}${now.ready ? '' : '（還在安裝，看 istock 與 istock-builder 的記錄）'}`);
  console.log(`伺服器：${STATES[now.server] ?? now.server}${now.since ? `，從 ${new Date(now.since).toLocaleString('sv-SE')}` : ''}${now.crashes ? `；自己結束過 ${now.crashes} 次` : ''}`);
  console.log(`行情：${now.source === 'sinopac' ? '真的' : '模擬（試跑）'}`);
  if (now.hold) console.log(now.hold === 'boot' ? '剛開機，等一下就開伺服器（要馬上開：./istock start）' : '等主機的時鐘校正好才開伺服器，原因看 istock 的記錄');
  console.log(`主機重開後：${WANTS[now.want] ?? now.want}`);
  if (now.problem) console.log(now.problem);
  if (now.updating) console.log(`更新：正在${now.updating}`);
  if (now.unproven) console.log('更新：剛換成新版，開好幾分鐘後才算數；開不好會自己換回上一版');
  console.log(keysText(layout));
  if (now.failed) console.log(`更新：上一次換成 ${now.failed.slice(0, 7)} 沒有開好，已經換回這一版${now.failedWhy ? `：${now.failedWhy}` : ''}`);
  if (now.inUse) console.log('另一台說它在用：這一台先不開');
  if (now.generation !== null && now.generation < now.newest) console.log('另一台的資料比較新：從控制面板把那一邊的資料放進來才能開；拿不回來的話用 ./istock use-this-data');
  if (now.supportEndsSoon) console.log(`注意：這台主機的作業系統 ${now.supportEnds} 起沒有安全更新`);
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString('sv-SE').slice(0, 5);
function keysText(layout: Layout): string {
  const state = readKeyGate(layout.data);
  if (state.kind === 'closed' && state.unlocked) return '真的券商金鑰：不准用。上次看到下單鎖沒開，已經自己關上：到券商網站作廢放在這台主機的金鑰，先不要再准許';
  return `真的券商金鑰：${{ closed: '不准用（平常就是這樣）', trial: `准許驗一次，到 ${state.kind === 'trial' ? clock(state.until) : ''} 為止`, open: '准許，下單鎖驗過了' }[state.kind]}`;
}

/** 准不准用真的金鑰。打開只在這裡（../key-gate.ts）：要真的終端機、要輸入確認，管家與面板都叫不到。 */
async function keys(layout: Layout, action: string | undefined): Promise<number> {
  const before = readKeyGate(layout.data);
  if (action === 'close') closeKeysByUser(layout.data);
  if (action === 'allow' && before.kind !== 'open') {
    if (!process.stdin.isTTY) { console.error('keys allow 要在主機的終端機裡自己輸入確認'); return 1; }
    if (before.kind === 'closed' && before.unlocked) console.log('⚠ 上次看到下單鎖沒開：那把金鑰要先作廢，原因查清楚之前不要再准許');
    console.log(`只准許驗一次下單鎖：${TRIAL_MS / 60_000} 分鐘內沒有全部通過就自己關上、停掉來源。先確認：`);
    console.log('  1. 另一台電腦的 iStock 已經停了，現在也不是交易時間');
    console.log('  2. 這把金鑰是另外給這台主機的，在券商網站只勾了行情，沒有勾交易');
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try { if ((await terminal.question('都確認了就輸入 allow：')).trim() !== 'allow') { console.log('沒有改'); return 1; } } finally { terminal.close(); }
    allowKeyTrial(layout.data);
    console.log('接著：./istock admin set-secret 存看盤的金鑰 → 等一兩分鐘登入 → ./istock admin check-source');
  }
  console.log(keysText(layout));
  return 0;
}

const FIVE_MINUTES = '（5 分鐘內有效，只能用一次）';

async function pair(layout: Layout): Promise<void> {
  const { host, code } = await pairDevice(layout.data, layout.serveStatus);
  console.log(`網址：https://${host}`);
  console.log(`配對碼：${code}${FIVE_MINUTES}`);
}

async function pairPanel(): Promise<void> {
  const { address, code } = await askManager(CONTROL_SOCKET, 'pair-panel') as { address: string; code: string };
  console.log(`在電腦的控制面板「主機」頁輸入：\n網址：${address}\n配對碼：${code}${FIVE_MINUTES}`);
}

async function panels(): Promise<void> {
  const list = await askManager(CONTROL_SOCKET, 'panels') as PanelInfo[];
  if (!list.length) console.log('還沒有配對過控制面板');
  const day = (at: number) => new Date(at).toLocaleDateString('sv-SE');
  for (const { id, createdAt, lastSeenAt } of list) console.log(`${id}：${day(createdAt)} 配對，最近用過 ${day(lastSeenAt)}`);
}

/** 盤中先問：換版時伺服器會停一兩分鐘。算不出現在是不是盤中時當成是。 */
async function mayUpdate(): Promise<'update' | 'update-anytime' | undefined> {
  if (!await import('./hours.ts').then(({ marketOpen }) => marketOpen(Date.now()), () => true)) return 'update';
  if (!process.stdin.isTTY) { console.error('現在是盤中，換版時行情會斷一兩分鐘，沒有更新。確定要的話加 --yes'); return undefined; }
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try { return /^y(?:es)?$/i.test((await terminal.question('現在是盤中，換版時行情會斷一兩分鐘。現在更新嗎？(y/N) ')).trim()) ? 'update-anytime' : undefined; } finally { terminal.close(); }
}

async function update(yes: boolean): Promise<number> {
  const action = yes ? 'update-anytime' : await mayUpdate();
  if (!action) return 1;
  console.log('正在查最新的版本、下載與打包，約幾分鐘；伺服器照跑');
  const { to } = await askManager(CONTROL_SOCKET, action) as { to: string | null };
  console.log(to === null ? '已經是最新的版本' : `新版 ${to.slice(0, 7)} 裝好了，現在換過去：容器會重開，伺服器停一兩分鐘。過幾分鐘用 ./istock status 看`);
  return 0;
}

async function useThisData(yes: boolean): Promise<number> {
  if (!yes) {
    if (!process.stdin.isTTY) { console.error('會放棄另一台比較新的改動，沒有做。確定要的話加 --yes'); return 1; }
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try { if (!/^y(?:es)?$/i.test((await terminal.question('另一台上比較新的自選股、提醒與畫線都不要了，用這一台的。確定嗎？(y/N) ')).trim())) return 1; } finally { terminal.close(); }
  }
  await askManager(CONTROL_SOCKET, 'use-this-data');
  console.log('好了，之後以這一台的為準；要開伺服器用 ./istock start');
  return 0;
}

function trialSummary(layout: Layout): string {
  try { return readFileSync(join(layout.app, TRIAL_SUMMARY), 'utf8').trim(); } catch { return '沒有試跑的摘要：還沒從模擬行情換成真的行情'; }
}

/** 伺服器的管理指令；--data-dir 由這裡給。 */
const admin = (layout: Layout, args: string[]) => spawnSync(process.execPath, [join(versionDir(layout), 'apps/server/src/admin-cli.ts'), '--data-dir', layout.data, ...args], { stdio: 'inherit' }).status ?? 1;
const summary = async () => { for (const line of await askManager(CONTROL_SOCKET, 'summary') as string[]) console.log(line); };

/** 每天看的數字。有一項問不到照樣印其他的。 */
const DAILY = [['到價提醒各段的時間', 'alert-timings'], ['行情中斷', 'alert-outages'], ['永豐今天的用量', 'usage'], ['全市場 1 分 K', 'minute-status'], ['帳務', 'accounting-status']] as const;
async function daily(layout: Layout): Promise<number> {
  console.log('— 摘要 —');
  await summary();
  let failed = 0;
  for (const [title, command] of DAILY) {
    console.log(`— ${title} —`);
    const code = admin(layout, [command]);
    failed ||= code;
  }
  return failed;
}

async function main(): Promise<number> {
  const { layout, rest } = parseLayout(process.argv.slice(2));
  const [command, ...args] = rest;
  // 這兩個在主機上直接做，管家不知道，會忘了另一台比較新。
  if (command === 'admin' && args.some((arg) => /^user-data-(?:import|keep)$/.test(arg))) { console.error('主機上放資料包用控制面板；要用主機自己的資料用 ./istock use-this-data'); return 2; }
  if (command === 'admin') return admin(layout, args);
  if (command === 'revoke-panel') {
    if (args.length !== 1 || !/^(?:all|[0-9a-f]+)$/.test(args[0]!)) { console.error(USAGE); return 2; }
    const count = await askManager(CONTROL_SOCKET, `revoke-panel ${args[0]}`) as number;
    console.log(count ? `撤銷了 ${count} 個` : '沒有這個面板，或已經撤銷了');
    return count ? 0 : 1;
  }
  const allowed: Record<string, string[]> = { summary: ['--trial'], update: ['--yes'], 'use-this-data': ['--yes'], keys: ['allow', 'close'] };
  if (args.length && !(args.length === 1 && allowed[command ?? '']?.includes(args[0]!))) { console.error(USAGE); return 2; }
  switch (command) {
    case 'status': await status(layout); return 0;
    case 'start': {
      const { ready } = await askManager(CONTROL_SOCKET, 'start') as { ready: boolean };
      console.log(ready ? '正在開，用 ./istock status 看好了沒' : '還在安裝，裝好就會開');
      return 0;
    }
    case 'stop': console.log('正在停，最多等 1 分半'); await askManager(CONTROL_SOCKET, 'stop'); console.log('停好了'); return 0;
    case 'summary': if (args.length) { console.log(trialSummary(layout)); return 0; } await summary(); return 0;
    case 'daily': return daily(layout);
    case 'standby': console.log('正在停，最多等 1 分半'); await askManager(CONTROL_SOCKET, 'standby'); console.log('停好了，待命中；要再開用 ./istock start'); return 0;
    case 'update': return update(args.length > 0);
    case 'use-this-data': return useThisData(args.length > 0);
    case 'keys': return keys(layout, args[0]);
    case 'pair': await pair(layout); return 0;
    case 'panel': await pairPanel(); return 0;
    case 'panels': await panels(); return 0;
    default: console.error(USAGE); return 2;
  }
}

if (import.meta.main) {
  try { process.exitCode = await main(); } catch (error) {
    console.error(error instanceof Error ? error.message : '失敗');
    process.exitCode = 1;
  }
}
