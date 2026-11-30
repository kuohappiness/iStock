// 最小的 WebSocket 伺服器端（RFC 6455），探針的回音測試用：只收不分段、64 KB 以內的文字與二進位訊息。
// 產品的 WebSocket 在第 4 段另外做；這裡只驗「經 tailscale serve 轉得過」，所以不加套件。
// 已知沒處理、探針頁碰不到的三個邊角（第 2 段獨立查核 N2）：對方只關 TCP 不送關閉訊框時這邊不關；和握手一起送到的位元組被丟掉；
// 累積的上限在切訊框之前檢查，連續幾則大訊息可能被誤判成太長。第 4 段不沿用這份；要用先修這三項。
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const MAX_MESSAGE = 64 * 1024;

/** Sec-WebSocket-Accept 的值（RFC 6455 第 4.2.2 節）。 */
export function acceptValue(key) {
  return createHash('sha1').update(key + GUID).digest('base64');
}

/** 伺服器送出的一個訊框（不加遮罩）。 */
export function frame(opcode, payload = Buffer.alloc(0)) {
  const length = payload.length;
  let head;
  if (length < 126) head = Buffer.from([0x80 | opcode, length]);
  else if (length < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(length, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([head, payload]);
}

/**
 * 從累積的位元組裡切出一個完整的訊框。不完整回傳 undefined；不合規定（沒有遮罩、分段、太長）回傳 { error: 關閉代碼 }。
 */
export function parseFrame(buffer) {
  if (buffer.length < 2) return undefined;
  const fin = (buffer[0] & 0x80) !== 0;
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  let length = buffer[1] & 0x7f;
  let offset = 2;
  if (!masked) return { error: 1002 };
  if (!fin || opcode === 0) return { error: 1003 };
  if (length === 126) {
    if (buffer.length < 4) return undefined;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return undefined;
    const big = buffer.readBigUInt64BE(2);
    if (big > BigInt(MAX_MESSAGE)) return { error: 1009 };
    length = Number(big);
    offset = 10;
  }
  if (length > MAX_MESSAGE) return { error: 1009 };
  if (buffer.length < offset + 4 + length) return undefined;
  const mask = buffer.subarray(offset, offset + 4);
  const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
  for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
  return { opcode, payload, size: offset + 4 + length };
}

/**
 * 接手一條已經升級的連線，收到的文字與二進位原樣送回。onMessage(次數) 每收一則呼叫一次；連線結束時呼叫 onClose(收到的則數)。
 */
export function echo(socket, { onMessage = () => {}, onClose = () => {} } = {}) {
  let pending = Buffer.alloc(0);
  let count = 0;
  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    onClose(count);
  };
  const fail = (code) => {
    const reason = Buffer.alloc(2);
    reason.writeUInt16BE(code);
    socket.end(frame(8, reason));
  };
  socket.on('data', (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    if (pending.length > MAX_MESSAGE + 14) return fail(1009);
    for (;;) {
      const parsed = parseFrame(pending);
      if (!parsed) return;
      if (parsed.error) return fail(parsed.error);
      pending = pending.subarray(parsed.size);
      if (parsed.opcode === 1 || parsed.opcode === 2) {
        count += 1;
        onMessage(count);
        socket.write(frame(parsed.opcode, parsed.payload));
      } else if (parsed.opcode === 9) socket.write(frame(10, parsed.payload));
      else if (parsed.opcode === 8) return socket.end(frame(8, parsed.payload.subarray(0, 2)));
      else if (parsed.opcode !== 10) return fail(1003);
    }
  });
  socket.on('close', finish);
  socket.on('error', () => socket.destroy());
}
