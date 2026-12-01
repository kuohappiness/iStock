// 最小的 WebSocket（RFC 6455）伺服器端：只做 iStock 用得到的（docs/tasks/skeleton.md 4a；D-004 第 7 點）。不另外裝套件。
// - 只收文字訊息（JSON）；裝置送來的一則訊息（含分段接起來的）超過上限（💡 64 KB）就用 1009 關掉，宣告的長度一超過就關，不先收完。
// - 裝置送來的框一定要有遮罩、不准用擴充（RSV 位元）；控制框（關閉、ping、pong）不能分段、不超過 125 位元組；違反就用 1002 關掉。
// - 二進位訊息用 1003 關掉；文字不是合法的 UTF-8 用 1007 關掉。
// - 一則訊息最多 💡 1,024 段（空的接續框也算），超過用 1009 關掉；回 pong 之前看送不出去的位元組，超過上限用 1013 關掉
//   （不然一台裝置可以送空框或 ping 一直撐大伺服器的記憶體：第 4 段第一輪審查 R1-S5）。
// - 送出去的不分段、不遮罩。送不出去（作業系統的緩衝區滿了）時，送的那一邊看 bufferedBytes 與 onDrain 決定要不要再拿下一筆。
// - 關閉：送出關閉框、結束寫入；對方 💡 1 秒內沒有關，就直接切斷。
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const CLOSE_WAIT_MS = 1000;
export const MAX_FRAGMENTS = 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });

export const CLOSE = {
  normal: 1000,
  goingAway: 1001,
  protocolError: 1002,
  unsupported: 1003,
  invalidData: 1007,
  policy: 1008,
  tooBig: 1009,
  serverError: 1011,
  tryAgain: 1013,
} as const;

/** 握手回應的 Sec-WebSocket-Accept。 */
export function acceptKey(key: string): string {
  return createHash('sha1').update(key + GUID).digest('base64');
}

/** 是不是合法的 WebSocket 握手（GET、版本 13、有 16 位元組的 key）。 */
export function isWebSocketRequest(req: IncomingMessage): boolean {
  const upgrade = req.headers.upgrade;
  const key = req.headers['sec-websocket-key'];
  if (req.method !== 'GET' || typeof upgrade !== 'string' || upgrade.toLowerCase() !== 'websocket') return false;
  if (req.headers['sec-websocket-version'] !== '13' || typeof key !== 'string') return false;
  return /^[A-Za-z0-9+/]{22}==$/.test(key);
}

/** 握手的回應（101）。額外的標頭（例如安全標頭、重設的 cookie）照樣帶。 */
export function handshakeResponse(req: IncomingMessage, headers: Readonly<Record<string, string>>): string {
  const lines = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey(String(req.headers['sec-websocket-key']))}`,
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
  ];
  return `${lines.join('\r\n')}\r\n\r\n`;
}

export interface WebSocketOptions {
  /** 裝置送來的一則訊息最多幾個位元組（💡 64 KB）。 */
  maxMessageBytes: number;
  /** 送不出去的位元組超過這個數就不再回 pong、直接關（和裝置的連線的上限一樣，💡 4 MB）。 */
  maxBufferedBytes: number;
}

export class WebSocketConnection {
  readonly #socket: Duplex;
  readonly #max: number;
  readonly #maxBuffered: number;
  #buffer: Buffer = Buffer.alloc(0);
  #fragments: Buffer[] = [];
  #fragmentBytes = 0;
  #closing = false;
  #closed = false;
  #closeTimer: ReturnType<typeof setTimeout> | undefined;
  #onMessage: ((text: string) => void) | undefined;
  #onClose: ((code: number) => void) | undefined;
  #onDrain: (() => void) | undefined;
  #closeCode: number = CLOSE.goingAway;

  constructor(socket: Duplex, head: Buffer, options: WebSocketOptions) {
    this.#socket = socket;
    this.#max = options.maxMessageBytes;
    this.#maxBuffered = options.maxBufferedBytes;
    socket.on('data', (chunk: Buffer) => this.#receive(chunk));
    socket.on('drain', () => this.#onDrain?.());
    socket.on('error', () => this.#finish());
    socket.on('close', () => this.#finish());
    socket.on('end', () => { if (!this.#closed) socket.end(); });
    if (head.length) queueMicrotask(() => this.#receive(head));
  }

  onMessage(listener: (text: string) => void): void { this.#onMessage = listener; }
  onClose(listener: (code: number) => void): void { this.#onClose = listener; }
  onDrain(listener: () => void): void { this.#onDrain = listener; }

  get open(): boolean { return !this.#closing && !this.#closed; }
  /** 還在這邊的緩衝區、沒交給作業系統的位元組。 */
  get bufferedBytes(): number { return this.#socket.writableLength; }
  /** 作業系統的緩衝區滿了：等 onDrain 再送。 */
  get needsDrain(): boolean { return (this.#socket as { writableNeedDrain?: boolean }).writableNeedDrain === true; }

  send(text: string): boolean {
    if (!this.open) return false;
    this.#write(0x1, Buffer.from(text, 'utf8'));
    return true;
  }

  /** 送出關閉框；對方 1 秒內沒有關就直接切斷。 */
  close(code: number = CLOSE.normal): void {
    if (this.#closing || this.#closed) return;
    this.#closing = true;
    this.#closeCode = code;
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code, 0);
    this.#write(0x8, payload);
    this.#socket.end();
    this.#closeTimer = setTimeout(() => this.#socket.destroy(), CLOSE_WAIT_MS);
    this.#closeTimer.unref?.();
  }

  /** 不送關閉框，直接切斷。 */
  terminate(): void {
    this.#socket.destroy();
    this.#finish();
  }

  #write(opcode: number, payload: Buffer) {
    const length = payload.length;
    let header: Buffer;
    if (length < 126) {
      header = Buffer.from([0x80 | opcode, length]);
    } else if (length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    this.#socket.write(Buffer.concat([header, payload]));
  }

  #fail(code: number) {
    this.close(code);
    this.#buffer = Buffer.alloc(0);
  }

  #finish() {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#closeTimer) clearTimeout(this.#closeTimer);
    this.#onClose?.(this.#closeCode);
  }

  #receive(chunk: Buffer) {
    if (this.#closing || this.#closed) return;
    this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk;
    for (;;) {
      if (this.#closing || this.#closed) return;
      const buffer = this.#buffer;
      if (buffer.length < 2) return;
      const fin = (buffer[0]! & 0x80) !== 0;
      const rsv = buffer[0]! & 0x70;
      const opcode = buffer[0]! & 0x0f;
      const masked = (buffer[1]! & 0x80) !== 0;
      let length = buffer[1]! & 0x7f;
      let offset = 2;
      if (rsv || !masked) return this.#fail(CLOSE.protocolError);
      const control = opcode >= 0x8;
      if (control && (!fin || length > 125)) return this.#fail(CLOSE.protocolError);
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        if (big > BigInt(this.#max)) return this.#fail(CLOSE.tooBig);
        length = Number(big);
        offset = 10;
      }
      // 宣告的長度一超過上限就關，不先收完。
      if (!control && this.#fragmentBytes + length > this.#max) return this.#fail(CLOSE.tooBig);
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
      for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i % 4]!;
      this.#buffer = buffer.subarray(offset + 4 + length);
      this.#frame(fin, opcode, payload);
    }
  }

  #frame(fin: boolean, opcode: number, payload: Buffer) {
    switch (opcode) {
      case 0x8: {
        // 對方要關：回一個關閉框（代碼照抄）就結束。
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : CLOSE.normal;
        this.close(code === 1005 || code === 1006 || code === 1015 ? CLOSE.normal : code);
        return;
      }
      case 0x9:
        if (this.bufferedBytes > this.#maxBuffered) { this.#fail(CLOSE.tryAgain); return; }
        this.#write(0xa, payload);
        return;
      case 0xa: return;
      case 0x2: this.#fail(CLOSE.unsupported); return;
      case 0x1:
      case 0x0: {
        if (opcode === 0x1 && this.#fragments.length) return this.#fail(CLOSE.protocolError);
        if (opcode === 0x0 && !this.#fragments.length) return this.#fail(CLOSE.protocolError);
        if (this.#fragments.length >= MAX_FRAGMENTS) return this.#fail(CLOSE.tooBig);
        this.#fragments.push(payload);
        this.#fragmentBytes += payload.length;
        if (!fin) return;
        const whole = this.#fragments.length === 1 ? this.#fragments[0]! : Buffer.concat(this.#fragments);
        this.#fragments = [];
        this.#fragmentBytes = 0;
        let text: string;
        try { text = decoder.decode(whole); } catch { this.#fail(CLOSE.invalidData); return; }
        this.#onMessage?.(text);
        return;
      }
      default:
        this.#fail(CLOSE.protocolError);
    }
  }
}
