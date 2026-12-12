// 管理通道的協定（docs/tasks/skeleton.md 4b 第 2 點）：一行一則 JSON，伺服器與 istock-admin 共用。
//
// 兩邊互相確認，通行碼本身不送出：
//   istock-admin → 伺服器  {"t":"hello","v":1,"nonce":<32 位元組的十六進位>}
//   伺服器 → istock-admin  {"t":"challenge","nonce":<32 位元組>,"proof":HMAC(通行碼, "server|" + 兩個 nonce)}
//   istock-admin 核對 proof；對不上就斷線、什麼都不再送（別的程式先佔住管道的名稱時，收到的只有 istock-admin 的 nonce）。
//   istock-admin → 伺服器  {"t":"auth","proof":HMAC(通行碼, "client|" + 兩個 nonce)}
//   伺服器核對；對不上就斷線。對上了回 {"t":"ready"}，之後才收指令。
// 指令：{"id":n,"cmd":"…","args":{…}} → {"id":n,"ok":true,"result":…} 或 {"id":n,"ok":false,"error":"…"}。
// 通行碼：伺服器每次啟動產生 32 個隨機位元組，寫進資料夾 admin/ 底下只有伺服器的帳號與使用者的帳號讀得到的檔。
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Socket } from 'node:net';

export const ADMIN_PROTOCOL = 1;
/** 一行最多幾個字（JavaScript 字串的長度，不含換行；💡 64 K）。 */
export const MAX_LINE = 64 * 1024;
/** 互相確認要在幾毫秒內做完（💡 5 秒）。 */
export const HANDSHAKE_MS = 5000;

export const newNonce = () => randomBytes(32).toString('hex');
export const isNonce = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

export function proof(passcode: Buffer, role: 'server' | 'client', clientNonce: string, serverNonce: string): string {
  return createHmac('sha256', passcode).update(`istock-admin/${role}|${clientNonce}|${serverNonce}`).digest('hex');
}

export function sameProof(a: unknown, b: string): boolean {
  if (typeof a !== 'string' || !/^[0-9a-f]{64}$/.test(a)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

/** 一行壞掉的原因：太長（超過 MAX_LINE），或不是 JSON 物件。 */
export type BadLine = 'too-long' | 'not-json';

/** 把 socket 切成一行一行的 JSON；一行太長或不是 JSON 物件就呼叫 onBad，帶上原因。 */
export function lines(socket: Socket, onLine: (message: Record<string, unknown>) => void, onBad: (reason: BadLine) => void): void {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    if (buffer.length > MAX_LINE && !buffer.includes('\n')) { buffer = ''; onBad('too-long'); return; }
    let at: number;
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (line.length > MAX_LINE) { onBad('too-long'); return; }
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { onBad('not-json'); return; }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) { onBad('not-json'); return; }
      onLine(parsed as Record<string, unknown>);
    }
  });
}

export const writeLine = (socket: Socket, message: unknown) => { if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`); };
