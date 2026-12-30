// 給控制面板的管理介面（docs/tasks/linux-host.md 3.3、3.4）：HTTP，開在 manager.sock，由 `tailscale serve` 的 8443 轉進來。
// 伺服器停著、還在安裝時也照樣回答。
// - 每一個要求照順序查：Funnel 的標頭 403、轉送的狀態不對（和伺服器同一套判斷）503、網址不對 421、像瀏覽器送的 403、鑰匙不對 401。
//   沒有鑰匙的只看得到這幾個狀態碼：不說版本、有沒有配對過、有沒有那個動作。
// - 不給瀏覽器用：帶 Origin 或 Sec-Fetch-* 的一律拒絕、不看 cookie、不回 CORS 的標頭、內容要是 application/json。
// - 只有 POST。/pair 拿配對碼換鑰匙；其他路徑是 panel-actions.ts 列出來的動作，帶 `Authorization: Bearer <鑰匙>`。
// - 答 {"ok":true,"result":…} 或 {"ok":false,"code":"…","error":"…"}；拿檔案的動作直接送檔案的內容。
import { closeSync, createReadStream } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { judgeServeStatus } from '../../../net/funnel.ts';
import { forwardsOf, MANAGER_SOCKET, readContainerServeStatus, sharedSocket } from '../container.ts';
import { ActionError } from './action-error.ts';
import { parseObject } from './files.ts';
import { SendFile } from './panel-actions.ts';
import type { PanelActions } from './panel-actions.ts';
import type { PanelKeys } from './panel-keys.ts';
import { PANEL_PORT, privateHostFrom } from './serve-host.ts';

/** 一把金鑰最多 4,096 個字，夠寬。 */
const BODY_MAX = 32 * 1024;
/** 整個檔多久要送完。 */
const FILE_MS = 10 * 60_000;
/** 同一個位址：這段時間內鑰匙錯這麼多次，就先不看它的鑰匙。 */
export const WRONG_MAX = 20;
export const WRONG_WINDOW_MS = 10 * 60_000;
/** 最多分開記幾個位址，超過的算在一起。 */
const SOURCES_MAX = 100;

export interface PanelServerOptions {
  /** 一般的內容多久（毫秒）要送完。測試才改。 */
  bodyMs?: number;
  /** 和轉接的容器共用的資料夾。 */
  socketDir: string;
  serveStatusDir: string;
  keys: PanelKeys;
  actions: PanelActions;
  log(text: string): void;
  /** 只往前走的時間（毫秒）。 */
  tick?: () => number;
}

const HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

/** 前面幾道檢查，不看鑰匙。通過是 undefined，不然是狀態碼。 */
function blocked(headers: IncomingMessage['headers'], socketDir: string, serveStatusDir: string): number | undefined {
  if (headers['tailscale-funnel-request'] !== undefined) return 403;
  const status = readContainerServeStatus(serveStatusDir, Date.now());
  if (status.kind !== 'ok' || !judgeServeStatus(status.stdout, forwardsOf(socketDir)).ok) return 503;
  // 轉給 Unix socket 時 Host 一律是 localhost，原本的網址在 X-Forwarded-Host（外面帶來的會被 Tailscale 蓋掉）。
  const host = privateHostFrom(status.stdout, PANEL_PORT);
  const named = headers['x-forwarded-host'];
  if (headers.host !== 'localhost' || host === undefined || typeof named !== 'string' || named.toLowerCase() !== `${host}:${PANEL_PORT}`) return 421;
  if (Object.keys(headers).some((name) => name === 'origin' || name.startsWith('sec-fetch-'))) return 403;
  return undefined;
}

/** 讀內容：太長、不是 JSON 物件是 undefined；沒有內容當成 {}。 */
async function readArgs(req: IncomingMessage, limitMs: number): Promise<Record<string, unknown> | undefined> {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  const late = setTimeout(() => { req.destroy(); }, limitMs);
  try {
    // 太長時不切斷連線，才回得了原因。
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += (chunk as Buffer).length;
      if (size > BODY_MAX) return undefined;
      chunks.push(chunk as Buffer);
    }
  } finally { clearTimeout(late); }
  return size ? parseObject(Buffer.concat(chunks).toString('utf8')) : {};
}

export function createPanelServer({ socketDir, serveStatusDir, keys, actions, log, tick = () => performance.now(), bodyMs = 30_000 }: PanelServerOptions): Server {
  /** 正在送、正在收的檔案：面板被撤銷時切斷。 */
  const sending = new Map<ServerResponse, string>();
  keys.onRevoke(() => {
    const left = new Set(keys.list().map(({ id }) => id));
    for (const [res, id] of sending) if (!left.has(id)) res.destroy();
  });

  const wrong = new Map<string, { since: number; count: number }>();
  /** 這個位址錯了幾次的那一筆；過期的拿掉。 */
  const wrongOf = (req: IncomingMessage) => {
    const now = tick();
    for (const [source, { since }] of wrong) if (now - since >= WRONG_WINDOW_MS) wrong.delete(source);
    const address = String(req.headers['x-forwarded-for'] ?? '');
    const source = wrong.has(address) || wrong.size < SOURCES_MAX ? address : '';
    return { source, count: wrong.get(source)?.count ?? 0, since: wrong.get(source)?.since ?? now };
  };

  const answer = (res: ServerResponse, status: number, body: unknown) => {
    if (res.headersSent || res.destroyed) { res.destroy(); return; }
    // 沒讀完的內容不等：這條連線不再用。
    res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8', ...(res.req.complete ? {} : { Connection: 'close' }) });
    res.end(JSON.stringify(body));
  };
  const no = { ok: false };

  const send = async (res: ServerResponse, { fd, size }: SendFile, panel: string) => {
    // 送到剛才看到的長度為止：log 正在長大。
    const file = createReadStream('', { fd, start: 0, end: Math.max(0, size - 1) });
    sending.set(res, panel);
    try {
      res.writeHead(200, { ...HEADERS, 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) });
      if (size) await pipeline(file, res); else res.end();
    } finally {
      sending.delete(res);
      file.destroy();
    }
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const stop = blocked(req.headers, socketDir, serveStatusDir);
    if (stop !== undefined) { answer(res, stop, no); return; }
    const name = req.method === 'POST' && req.url?.startsWith('/') ? req.url.slice(1) : '';

    if (name === 'pair') {
      const args = await readArgs(req, bodyMs);
      const paired = args && keys.pair(args.code);
      if (!paired) { answer(res, 401, no); return; }
      wrong.delete(wrongOf(req).source);
      answer(res, 200, { ok: true, result: paired });
      return;
    }

    const key = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1];
    if (key === undefined) { answer(res, 401, no); return; }
    const before = wrongOf(req);
    if (before.count >= WRONG_MAX) { answer(res, 429, no); return; }
    const panel = keys.find(key);
    if (!panel) {
      wrong.set(before.source, { since: before.since, count: before.count + 1 });
      if (before.count === 0) log('面板：有人用不對的鑰匙（可能是撤銷過的面板）');
      answer(res, 401, no);
      return;
    }

    const action = Object.hasOwn(actions, name) ? actions[name]! : undefined;
    if (!action) { log('面板：沒有這個動作'); answer(res, 404, { ...no, code: 'no-action', error: '主機沒有這個動作：主機或面板的版本太舊' }); return; }
    const say = (result: string) => { log(`面板：${action.title}：${result}`); };
    const args = action.file ? (req.headers['content-type'] === 'application/octet-stream' ? {} : undefined) : await readArgs(req, bodyMs);
    const names = Object.keys(action.args ?? {});
    if (!args || Object.keys(args).length !== names.length || !names.every((one) => action.args![one]!(args[one]))) {
      say('內容不對，沒有做');
      answer(res, 400, { ...no, code: 'bad-args', error: '內容不對' });
      return;
    }
    // 讀內容的時候被撤銷了。
    if (!keys.find(key)) { answer(res, 401, no); return; }
    let result: unknown;
    // 面板不等了（使用者要做別的）、斷線了。
    const gone = new AbortController();
    res.once('close', () => { if (!res.writableFinished) gone.abort(); });
    if (action.file) sending.set(res, panel.id);
    try { result = await action.run(args, req, () => keys.find(key) !== undefined, gone.signal); } catch (error) {
      const code = error instanceof ActionError ? error.code : (error as { code?: unknown }).code;
      // 作業系統的錯誤只說代碼：文字裡有路徑。
      const text = typeof code === 'string' && !(error instanceof ActionError) ? `沒有做成（${code}）` : error instanceof Error ? error.message : '沒有做成';
      say(`沒有做（${typeof code === 'string' ? code : '失敗'}）`);
      answer(res, 409, { ...no, code: error instanceof ActionError ? error.code : 'failed', error: text });
      return;
    } finally { sending.delete(res); }
    // 做檔的時候被撤銷了：不送。
    if (result instanceof SendFile && !keys.find(key)) { closeSync(result.fd); answer(res, 401, no); return; }
    if (result instanceof SendFile) await send(res, result, panel.id); else answer(res, 200, { ok: true, result: result ?? null });
    if (!action.quiet) say('好了');
  };

  const server = createServer({ maxHeaderSize: 8 * 1024, headersTimeout: 10_000, requestTimeout: FILE_MS }, (req, res) => {
    // 送到一半對方斷線也會走到這裡。
    handle(req, res).catch(() => { answer(res, 500, no); });
  });
  server.maxConnections = 50;
  return server;
}

/** 開在共用的資料夾裡，只有轉接的帳號連得到（和伺服器的 socket 同一套檢查）。 */
export async function listenPanel(options: PanelServerOptions): Promise<Server> {
  const socket = sharedSocket(options.socketDir, MANAGER_SOCKET);
  await socket.prepare();
  const server = createPanelServer(options);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket.path, () => { server.off('error', reject); resolve(); });
  });
  try { socket.secure(); } catch (error) { server.close(); throw error; }
  return server;
}
