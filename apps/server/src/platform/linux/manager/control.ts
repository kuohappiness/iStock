// 管家在容器裡的控制通道（docs/tasks/linux-host.md 3.3）：一個只有同一個帳號連得到的 Unix socket，一行 JSON 問、一行 JSON 答。
// 只認列出來的動作，最多一個簡單的字當參數。給終端機的指令（cli.ts）用；面板用的管理介面是另外一個，要鑰匙（panel-server.ts）。
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import type { Server } from 'node:net';
import { dirname } from 'node:path';

/** /tmp 是記憶體裡的，容器重開就清空，不會有上一次的留著。 */
export const CONTROL_SOCKET = '/tmp/istock-manager/control.sock';
const REQUEST_MAX = 1024;

/** 要參數的寫成收一個字的函式；沒有參數的動作收到參數就拒絕，反過來也是。 */
export type ControlActions = Record<string, ((arg: string) => Promise<unknown> | unknown) | (() => Promise<unknown> | unknown)>;

export function listenControl(path: string, actions: ControlActions): Promise<Server> {
  const folder = dirname(path);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  rmSync(path, { force: true });
  const server = createServer((socket) => {
    let text = '';
    let asked = false;
    socket.setEncoding('utf8');
    socket.on('error', () => undefined);
    socket.setTimeout(10_000, () => { if (!asked) socket.destroy(); });
    socket.on('data', (chunk: string) => {
      if (asked) return;
      text += chunk;
      if (text.length > REQUEST_MAX) { socket.destroy(); return; }
      if (!text.includes('\n')) return;
      asked = true;
      const [name, ...args] = text.slice(0, text.indexOf('\n')).split(' ') as [string, ...string[]];
      const found = Object.hasOwn(actions, name) ? actions[name] : undefined;
      const action = found?.length === args.length ? found : undefined;
      void (async () => {
        const answer = await (async () => (action ? { ok: true, result: await action(args[0]!) } : { ok: false, error: '沒有這個動作' }))()
          .catch((error: unknown) => ({ ok: false, error: error instanceof Error ? error.message : '失敗' }));
        socket.end(`${JSON.stringify(answer)}\n`);
      })();
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => { chmodSync(path, 0o600); resolve(server); });
  });
}

/** 問管家一件事（要參數的寫「名稱 參數」）；管家沒在跑、動作失敗都丟出錯誤。 */
export function askManager(path: string, name: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    let text = '';
    socket.setEncoding('utf8');
    socket.once('error', () => reject(new Error('連不上管家：容器可能還在啟動，看一下它的記錄')));
    socket.once('connect', () => socket.write(`${name}\n`));
    socket.on('data', (chunk: string) => { text += chunk; });
    socket.once('end', () => {
      try {
        const answer = JSON.parse(text) as { ok: boolean; result?: unknown; error?: string };
        if (answer.ok) resolve(answer.result); else reject(new Error(answer.error ?? '失敗'));
      } catch { reject(new Error('管家沒有回答')); }
    });
  });
}
