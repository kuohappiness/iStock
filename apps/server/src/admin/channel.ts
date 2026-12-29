// 管理通道的伺服器那一邊（docs/tasks/skeleton.md 4b 第 2 點）。Linux 用只有自己讀寫得到的 Unix socket（0600，放在 0700 的資料夾）；
// Windows 用具名管道。伺服器要當第一個建立那個名稱的：被別的程式先佔住就拒絕啟動並說原因。
// 沒通過互相確認（protocol.ts）的連線，什麼指令都不能下。指令的參數與結果不寫進 log（裡面可能有金鑰與配對碼）。
import { randomBytes } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { join } from 'node:path';
import type { Logger } from '../core/log.ts';
import type { Platform } from '../platform/index.ts';
import { HANDSHAKE_MS, MAX_LINE, isNonce, lines, newNonce, proof, sameProof, writeLine } from './protocol.ts';

export type AdminCommand = (args: Record<string, unknown>) => Promise<unknown> | unknown;

export class AdminChannelBusyError extends Error {
  readonly code = 'ADMIN_BUSY';
  constructor() {
    super('管理通道的名稱已經有程式在用（另一個伺服器在跑，或有別的程式先佔住）：伺服器不啟動');
    this.name = 'AdminChannelBusyError';
  }
}

/** 使用者看得懂的錯誤（指令被拒絕的原因）；其他錯誤只回「指令失敗」。 */
export class AdminError extends Error {
  /** 給程式看的原因；istock-admin 直接做的那幾個指令用 --json 印出來。 */
  readonly code: string | undefined;
  constructor(message: string, code?: string) {
    super(message);
    this.name = 'AdminError';
    this.code = code;
  }
}

export interface AdminChannelOptions {
  dataDir: string;
  platform: Platform;
  commands: Readonly<Record<string, AdminCommand>>;
  log?: Logger | undefined;
  /**
   * 另外讀得到通行碼、連得上的帳號（Windows 的 SID；伺服器用服務帳號跑時的使用者自己的帳號，6b）。
   * 具名管道只給這些帳號與自己、SYSTEM、Administrators（platform.secureEndpoint）。
   */
  readers?: readonly string[];
}

export interface AdminChannel {
  readonly endpoint: string;
  /** 通行碼的檔。 */
  readonly keyFile: string;
  listen(): Promise<void>;
  close(): Promise<void>;
}

export const adminDir = (dataDir: string) => join(dataDir, 'admin');
export const adminKeyFile = (dataDir: string) => join(adminDir(dataDir), 'admin.key');

export function createAdminChannel(options: AdminChannelOptions): AdminChannel {
  const { platform, log } = options;
  const endpoint = platform.adminEndpoint(options.dataDir);
  const keyFile = adminKeyFile(options.dataDir);
  let passcode: Buffer | undefined;
  let server: Server | undefined;
  const sockets = new Set<Socket>();

  /**
   * 指令的結果寫成一行送回去。超過一行的上限（MAX_LINE）就不送、改回「回應太長」（改善 16）：
   * 送了 istock-admin 也讀不完，只能斷線；這樣連線留著，log 記下是哪個指令（不記結果）。
   * 結果轉不成 JSON（BigInt、循環參照）回「指令失敗」：不讓它變成沒人接的錯誤，把伺服器弄停。
   */
  const reply = (socket: Socket, id: unknown, cmd: string, result: unknown) => {
    let line: string;
    try {
      line = JSON.stringify({ id, ok: true, result });
    } catch (error) {
      log?.error('admin.command-failed', error, { cmd });
      writeLine(socket, { id, ok: false, error: '指令失敗（伺服器的 log 有原因）' });
      return;
    }
    if (line.length <= MAX_LINE) { if (!socket.destroyed) socket.write(`${line}\n`); return; }
    log?.warn('admin.response-too-long', { cmd, length: line.length });
    writeLine(socket, { id, ok: false, error: `回應太長（一行超過管理通道的上限 ${MAX_LINE.toLocaleString('en-US')} 個字），伺服器沒有送出` });
  };

  const serve = (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    const key = passcode!;
    let stage: 'hello' | 'auth' | 'ready' = 'hello';
    let clientNonce = '';
    let serverNonce = '';
    const timer = setTimeout(() => { if (stage !== 'ready') socket.destroy(); }, HANDSHAKE_MS);
    timer.unref();
    const bad = () => socket.destroy();
    lines(socket, (message) => {
      if (stage === 'hello') {
        if (message.t !== 'hello' || message.v !== 1 || !isNonce(message.nonce)) return bad();
        clientNonce = message.nonce;
        serverNonce = newNonce();
        stage = 'auth';
        writeLine(socket, { t: 'challenge', nonce: serverNonce, proof: proof(key, 'server', clientNonce, serverNonce) });
        return;
      }
      if (stage === 'auth') {
        if (message.t !== 'auth' || !sameProof(message.proof, proof(key, 'client', clientNonce, serverNonce))) {
          log?.warn('admin.auth-failed');
          return bad();
        }
        stage = 'ready';
        clearTimeout(timer);
        writeLine(socket, { t: 'ready' });
        return;
      }
      // 只把整數的 id 放回去：別的值（例如很長的字串）放回去，回應那一行本身就可能超過上限（改善 16 第 1 輪查核 R3）。
      const id = Number.isSafeInteger(message.id) ? message.id : null;
      const cmd = message.cmd;
      const handler = typeof cmd === 'string' && Object.hasOwn(options.commands, cmd) ? options.commands[cmd] : undefined;
      if (!handler) { writeLine(socket, { id, ok: false, error: '不認得的指令' }); return; }
      const args = typeof message.args === 'object' && message.args !== null && !Array.isArray(message.args) ? message.args as Record<string, unknown> : {};
      // 傳檔的一段一段不記：一個檔有好幾百段，頭尾的指令記得到。
      if (!String(cmd).endsWith('-part')) log?.info('admin.command', { cmd });
      Promise.resolve().then(() => handler(args)).then(
        (result) => reply(socket, id, cmd as string, result),
        (error: unknown) => {
          if (error instanceof AdminError) writeLine(socket, { id, ok: false, error: error.message });
          else {
            log?.error('admin.command-failed', error, { cmd });
            writeLine(socket, { id, ok: false, error: '指令失敗（伺服器的 log 有原因）' });
          }
        },
      );
    }, bad);
  };

  return {
    endpoint,
    keyFile,
    async listen() {
      platform.preparePrivateDir(adminDir(options.dataDir));
      if ((await platform.clearStaleEndpoint(endpoint)) === 'busy') throw new AdminChannelBusyError();
      // 每次啟動換一組通行碼。上一次的檔先刪掉；這次的檔等端點的權限設好才寫（R1-1）：設好之前沒有人過得了互相確認，
      // 「通行碼的檔出現」就等於管理通道可以用了。
      passcode = randomBytes(32);
      rmSync(keyFile, { force: true });
      // 之後任何一步失敗（聽、保護端點、寫檔、設權限）都把通行碼的檔刪掉、不留著在聽的端點與已經連上的連線：
      // 權限沒設好的通行碼不能留在磁碟上；保護端點要等 PowerShell，那段時間連進來的連線也要斷掉，不然 close 會一直等它們。
      try {
        server = createServer(serve);
        await new Promise<void>((resolve, reject) => {
          server!.once('error', (error: NodeJS.ErrnoException) => reject(error.code === 'EADDRINUSE' || error.code === 'EACCES' ? new AdminChannelBusyError() : error));
          // 不給 readableAll、writableAll：那會開給所有帳號讀寫（W1 探針）。readers 的權限由 secureEndpoint 設。
          server!.listen({ path: endpoint }, () => resolve());
        });
        await platform.secureEndpoint(endpoint, options.readers);
        // 資料夾已經只有自己進得去（Linux 0700；Windows 的權限照資料夾繼承），寫好之後檔本身再設一次。
        writeFileSync(keyFile, passcode.toString('hex'), { flag: 'wx' });
        platform.restrictFile(keyFile, options.readers);
      } catch (error) {
        const listening = server?.listening ? server : undefined;
        server = undefined;
        for (const socket of sockets) socket.destroy();
        if (listening) await new Promise<void>((resolve) => listening.close(() => resolve()));
        rmSync(keyFile, { force: true });
        throw error;
      }
    },
    // 呼叫端（server.ts）等 listen 回來才接上 close：listen 還在等的時候叫 close，通行碼的檔可能在之後才寫出來。
    async close() {
      for (const socket of sockets) socket.destroy();
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      rmSync(keyFile, { force: true });
    },
  };
}
