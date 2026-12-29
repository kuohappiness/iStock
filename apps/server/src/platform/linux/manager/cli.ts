// 在 istock 容器的終端機裡用的指令：./istock <指令>（管家每次啟動時把它寫在 /app，指到現在這一版）。
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { connectAdmin } from '../../../admin/client.ts';
import { adminKeyFile } from '../../../admin/channel.ts';
import { currentPlatform } from '../../index.ts';
import { SERVE_STATUS_FILE } from '../../shared.ts';
import { askManager, CONTROL_SOCKET } from './control.ts';
import { parseObject, readUntrusted } from './files.ts';
import { parseLayout, versionDir } from './layout.ts';
import type { Layout } from './layout.ts';

const USAGE = `用法：./istock <指令>
  status          現在怎麼樣
  start           開伺服器
  stop            停伺服器（主機重開也維持關著）
  pair            產生配對碼，用手機或電腦的瀏覽器打開印出來的網址輸入
  admin <指令>    伺服器的其他管理指令，不寫指令會列出全部`;

const STATES: Record<string, string> = { off: '關著', starting: '正在啟動', running: '開著', stopping: '正在停止', waiting: '自己結束了，等一下再開' };

/** Tailscale 容器寫的狀態檔裡，轉給伺服器（443）的那個網址；還沒設好是 undefined。伺服器存的時候還會再查一次格式。 */
export function privateHostFrom(text: string | undefined): string | undefined {
  const web = parseObject(text)?.Web;
  if (typeof web !== 'object' || web === null) return undefined;
  const hosts = Object.keys(web).filter((key) => /^[a-z0-9-]+(?:\.[a-z0-9-]+)+:443$/.test(key));
  return hosts.length === 1 ? hosts[0]!.slice(0, -':443'.length) : undefined;
}

async function admin<T>(layout: Layout, work: (call: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>) => Promise<T>): Promise<T> {
  let client;
  try {
    client = await connectAdmin(currentPlatform().adminEndpoint(layout.data), Buffer.from(readFileSync(adminKeyFile(layout.data), 'utf8').trim(), 'hex'));
  } catch { throw new Error('伺服器還沒好：用 ./istock status 看，好了再試'); }
  try { return await work((cmd, args) => client.call(cmd, args)); } finally { client.close(); }
}

async function status(): Promise<void> {
  const now = await askManager(CONTROL_SOCKET, 'status') as { version: string; ready: boolean; want: string; server: string; since: number | null; crashes: number };
  console.log(`版本：${now.version.slice(0, 7)}${now.ready ? '' : '（還在安裝，看 istock 與 istock-builder 的記錄）'}`);
  console.log(`伺服器：${STATES[now.server] ?? now.server}${now.since ? `，從 ${new Date(now.since).toLocaleString('sv-SE')}` : ''}${now.crashes ? `；自己結束過 ${now.crashes} 次` : ''}`);
  console.log(`主機重開後：${now.want === 'on' ? '自己開起來' : '維持關著'}`);
}

async function pair(layout: Layout): Promise<void> {
  const host = privateHostFrom(readUntrusted(join(layout.serveStatus, SERVE_STATUS_FILE), 256 * 1024));
  if (!host) throw new Error('Tailscale 還沒登入或轉送還沒設好：看 istock-tailscale 的記錄');
  await admin(layout, async (call) => {
    await call('set-host', { host });
    const { code } = await call('pair') as { code: string };
    console.log(`網址：https://${host}`);
    console.log(`配對碼：${code}（5 分鐘內有效，只能用一次）`);
  });
}

async function main(): Promise<number> {
  const { layout, rest } = parseLayout(process.argv.slice(2));
  const [command, ...args] = rest;
  if (command === 'admin') return spawnSync(process.execPath, [join(versionDir(layout), 'apps/server/src/admin-cli.ts'), '--data-dir', layout.data, ...args], { stdio: 'inherit' }).status ?? 1;
  if (args.length) { console.error(USAGE); return 2; }
  switch (command) {
    case 'status': await status(); return 0;
    case 'start': {
      const { ready } = await askManager(CONTROL_SOCKET, 'start') as { ready: boolean };
      console.log(ready ? '正在開，用 ./istock status 看好了沒' : '還在安裝，裝好就會開');
      return 0;
    }
    case 'stop': console.log('正在停，最多等 1 分半'); await askManager(CONTROL_SOCKET, 'stop'); console.log('停好了'); return 0;
    case 'pair': await pair(layout); return 0;
    default: console.error(USAGE); return 2;
  }
}

if (import.meta.main) {
  try { process.exitCode = await main(); } catch (error) {
    console.error(error instanceof Error ? error.message : '失敗');
    process.exitCode = 1;
  }
}
