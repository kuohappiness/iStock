// istock-admin 這一邊的管理通道（docs/tasks/skeleton.md 4b 第 2 點）：先確認對方是真的伺服器，才送任何東西（尤其是金鑰）。
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { HANDSHAKE_MS, isNonce, lines, newNonce, proof, sameProof, writeLine } from './protocol.ts';

export class NotServerError extends Error {
  constructor() {
    super('管理通道另一頭不是這個伺服器（互相確認沒通過）：停下，什麼都沒送');
    this.name = 'NotServerError';
  }
}

export interface AdminClient {
  call(cmd: string, args?: Record<string, unknown>): Promise<unknown>;
  close(): void;
}

/** 連上管理通道、做完互相確認。連不上、對方不是真的伺服器、逾時都丟出錯誤。 */
export function connectAdmin(endpoint: string, passcode: Buffer): Promise<AdminClient> {
  return new Promise((resolve, reject) => {
    const socket: Socket = connect(endpoint);
    const clientNonce = newNonce();
    let serverNonce = '';
    let stage: 'challenge' | 'ready' | 'open' = 'challenge';
    let nextId = 1;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    const timer = setTimeout(() => { fail(new Error('管理通道沒有回應')); }, HANDSHAKE_MS);
    timer.unref();
    let settled = false;
    const fail = (error: Error) => {
      socket.destroy();
      for (const p of pending.values()) p.reject(error);
      pending.clear();
      if (!settled) { settled = true; clearTimeout(timer); reject(error); }
    };
    socket.on('error', (error) => fail(error));
    socket.on('close', () => fail(new Error('管理通道斷了')));
    socket.once('connect', () => writeLine(socket, { t: 'hello', v: 1, nonce: clientNonce }));
    lines(socket, (message) => {
      if (stage === 'challenge') {
        if (message.t !== 'challenge' || !isNonce(message.nonce)) return fail(new NotServerError());
        serverNonce = message.nonce;
        // 對方要先證明自己有通行碼；對不上就停下，連 auth 都不送。
        if (!sameProof(message.proof, proof(passcode, 'server', clientNonce, serverNonce))) return fail(new NotServerError());
        stage = 'ready';
        writeLine(socket, { t: 'auth', proof: proof(passcode, 'client', clientNonce, serverNonce) });
        return;
      }
      if (stage === 'ready') {
        if (message.t !== 'ready') return fail(new NotServerError());
        stage = 'open';
        settled = true;
        clearTimeout(timer);
        resolve({
          call(cmd, args = {}) {
            const id = nextId++;
            return new Promise((res, rej) => {
              pending.set(id, { resolve: res, reject: rej });
              writeLine(socket, { id, cmd, args });
            });
          },
          close: () => { settled = true; socket.end(); },
        });
        return;
      }
      const p = typeof message.id === 'number' ? pending.get(message.id) : undefined;
      if (!p) return;
      pending.delete(message.id as number);
      if (message.ok === true) p.resolve(message.result);
      else p.reject(new Error(typeof message.error === 'string' ? message.error : '指令失敗'));
    }, () => fail(new NotServerError()));
  });
}
