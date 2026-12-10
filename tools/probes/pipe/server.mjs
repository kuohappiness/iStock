// W1 探針的測試伺服器（tools/probes/pipe/pipe.ps1 叫）：用 Node 聽一個具名管道，每個連線先送一行 "server"。
// mode：open = 改善 4 之前帶 --operator-sid 的做法（readableAll、writableAll）；default = 不給（libuv 預設的權限）；
// narrowed = 不給，聽了之後用 apps/server 的 restrictPipe 只給 readers。聽好了寫 ready 檔，之後一直聽到被結束。
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:net';

const [name, mode, readyFile, ...readers] = process.argv.slice(2);
const server = createServer((socket) => {
  socket.on('error', () => socket.destroy());
  socket.write('server\n');
});
const open = mode === 'open';
server.listen({ path: name, readableAll: open, writableAll: open }, async () => {
  let status = 'ready';
  if (mode === 'narrowed') {
    const { restrictPipe } = await import('../../../apps/server/src/platform/windows/pipe-acl.ts');
    try { await restrictPipe(name, readers); } catch (error) { status = `restrict-failed: ${error.cause ?? error.message}`; }
  }
  writeFileSync(readyFile, status);
});
