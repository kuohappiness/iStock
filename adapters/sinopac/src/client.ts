// 連本機的 `shioaji` 程式（docs/tasks/skeleton.md 6a 第 3 點、6-2）：
// - 只呼叫允許清單（wire.ts 的 ALLOWED）裡的「方法加路徑」；清單外的在送出之前就拒絕（不送）。
// - 認證是每個請求的標頭放「金鑰:密鑰」（〈平台事實〉）：請求的標頭一律不寫進 log，錯誤也不帶請求的內容與回應的內文
//   （只帶狀態碼與路徑；5xx 另帶遮過的錯誤訊息）。
// - 只連 127.0.0.1。不用認證的 /api/v1/health、/api/v1/info 不帶金鑰（程式還沒起來時，佔住那個埠的別的程式拿不到）；
//   帶金鑰的請求在 canSend() 是 false 時不送（第 8 段接上程序的狀態：不是 running 就不送）。不跟著轉址走。
import { isAllowed } from './wire.ts';

/**
 * 錯誤訊息只留看得出原因的字：像金鑰或識別資料的長字段（10 個字以上、帶數字或 + / = 的英數字段，或 20 個字以上的任何英數字段）、5 位以上的數字、
 * 網址與 email 都換成「…」，最多 400 個字（Solace 的錯誤後面有 sub_code 等細節，第 8 段握手）。
 */
export function safeMessage(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .replace(/[\w.+-]+@[\w.-]+/g, '…')
    .replace(/\b\w+:\/\/\S+/g, '…')
    // 只有英文字母的字（例如 established、LoginFailure）留著：錯誤的原因多半寫在這種字裡；金鑰至少 20 個字，整段出現就會被遮。
    // Solace 的子代碼（SubCode(…) 裡只有英文字母的名稱，例如 LoginFailure、TimeoutWaitingForResponse）是錯誤的原因，不管多長都留著。
    .replace(/[A-Za-z0-9+/=_-]{10,}/g, (t, at: number, all: string) => (all.slice(Math.max(0, at - 8), at) === 'SubCode(' && /^[A-Za-z]+$/.test(t)) || (t.length < 20 && !/[0-9+/=]/.test(t)) ? t : '…')
    .replace(/\d{5,}/g, '…')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned ? cleaned.slice(0, 400) : undefined;
}

export type ClientError =
  | { kind: 'refused' } // 不在允許清單裡（沒有送出）
  /** recovering：只有 health 的 503 有，內文的 session_recovering（shioaji 說自己不健康時回 503，內文還是那份狀態）。 */
  | { kind: 'http'; status: number; code?: string | undefined; message?: string | undefined; recovering?: boolean }
  | { kind: 'network' }
  | { kind: 'timeout' }
  | { kind: 'format' };

export type ClientResult<T> = { ok: true; value: T } | { ok: false; error: ClientError };

export interface ShioajiClientOptions {
  port: number;
  /** 「金鑰:密鑰」；只在請求的標頭裡。 */
  auth: () => string;
  timeoutMs?: number;
  /** 帶金鑰的請求送不送（第 8 段接 `shioaji` 程序的狀態與「聽那個埠的是自己啟動的那一個」）；預設一律送。 */
  canSend?: () => boolean;
  /** 測試換掉；預設是全域的 fetch。 */
  fetch?: typeof fetch;
}

/** 不用認證的路徑：不帶金鑰。 */
const PUBLIC = new Set(['/api/v1/health', '/api/v1/info']);

export interface SseEvent { event: string; data: string }

export interface ShioajiClient {
  get<T>(path: string, query?: Record<string, string | number>): Promise<ClientResult<T>>;
  post<T>(path: string, body: unknown): Promise<ClientResult<T>>;
  /** 打開 SSE：連上（回應 200）時呼叫 onOpen，每個事件呼叫 onEvent；連線斷了呼叫 onClose。回傳關掉它的函式。 */
  /** onChunk：每收到一段（含只有註解的心跳）呼叫一次，給沉默偵測用。 */
  stream(path: string, onEvent: (event: SseEvent) => void, onClose: (error?: ClientError) => void, onOpen?: () => void, onChunk?: () => void): () => void;
}

export function createShioajiClient(options: ShioajiClientOptions): ShioajiClient {
  const base = `http://127.0.0.1:${options.port}`;
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const canSend = options.canSend ?? (() => true);
  const headers = (json: boolean, path: string): Record<string, string> => ({
    ...(PUBLIC.has(path) ? {} : { Authorization: `Bearer ${options.auth()}` }),
    Accept: json ? 'application/json' : 'text/event-stream',
    ...(json ? { 'Content-Type': 'application/json' } : {}),
  });

  const call = async <T>(method: 'GET' | 'POST', path: string, url: string, body?: unknown): Promise<ClientResult<T>> => {
    if (!isAllowed(method, path)) return { ok: false, error: { kind: 'refused' } };
    if (!PUBLIC.has(path) && !canSend()) return { ok: false, error: { kind: 'network' } };
    let response: Response;
    try {
      response = await doFetch(url, {
        method, headers: headers(true, path), redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      return { ok: false, error: { kind: (error as Error)?.name === 'TimeoutError' ? 'timeout' : 'network' } };
    }
    let text: string;
    try { text = await response.text(); } catch { return { ok: false, error: { kind: 'network' } }; }
    if (!response.ok) {
      // 錯誤的內文只取代碼欄位；訊息只有 5xx 才帶，而且先遮過（訊息可能把請求的內容帶回來）。
      let code: string | undefined;
      let message: string | undefined;
      let recovering: boolean | undefined;
      // 1.8.0 的 ErrorResponse 的 code 是數字（uint32）：數字也收，換成文字。
      try {
        const value = JSON.parse(text) as { code?: unknown; session_recovering?: unknown };
        if (path === '/api/v1/health' && response.status === 503 && typeof value.session_recovering === 'boolean') recovering = value.session_recovering;
        if (typeof value.code === 'number' && Number.isSafeInteger(value.code)) code = String(value.code);
        else if (typeof value.code === 'string' && /^[\w.-]{1,40}$/.test(value.code)) code = value.code;
        // 5xx 的訊息是 shioaji 自己哪裡出錯（第 8 段握手：清單回 500，代碼沒有更細）：遮掉後帶出來，見 safeMessage。
        if (response.status >= 500) message = safeMessage((value as { message?: unknown }).message);
      } catch { /* 不是 JSON */ }
      return { ok: false, error: { kind: 'http', status: response.status, code, message, ...(recovering === undefined ? {} : { recovering }) } };
    }
    try { return { ok: true, value: JSON.parse(text) as T }; } catch { return { ok: false, error: { kind: 'format' } }; }
  };

  return {
    get(path, query) {
      const qs = query ? `?${new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString()}` : '';
      return call('GET', path, `${base}${path}${qs}`);
    },
    post(path, body) {
      return call('POST', path, `${base}${path}`, body);
    },
    stream(path, onEvent, onClose, onOpen, onChunk) {
      const controller = new AbortController();
      if (!isAllowed('GET', path)) { queueMicrotask(() => onClose({ kind: 'refused' })); return () => {}; }
      if (!canSend()) { queueMicrotask(() => onClose({ kind: 'network' })); return () => {}; }
      let closed = false;
      const finish = (error?: ClientError) => { if (!closed) { closed = true; onClose(error); } };
      void (async () => {
        let response: Response;
        try {
          response = await doFetch(`${base}${path}`, { method: 'GET', headers: headers(false, path), redirect: 'error', signal: controller.signal });
        } catch {
          finish(controller.signal.aborted ? undefined : { kind: 'network' });
          return;
        }
        if (!response.ok || !response.body) { finish({ kind: 'http', status: response.status }); return; }
        if (!closed) onOpen?.();
        const decoder = new TextDecoder();
        let buffer = '';
        let event = 'message';
        let data: string[] = [];
        try {
          for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
            buffer += decoder.decode(chunk, { stream: true });
            let nl: number;
            while ((nl = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, nl).replace(/\r$/, '');
              buffer = buffer.slice(nl + 1);
              if (line === '') {
                if (data.length) onEvent({ event, data: data.join('\n') });
                event = 'message';
                data = [];
              } else if (line.startsWith(':')) {
                // 註解（保持連線用）。
              } else {
                const colon = line.indexOf(':');
                const field = colon < 0 ? line : line.slice(0, colon);
                const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
                if (field === 'event') event = value;
                else if (field === 'data') data.push(value);
              }
            }
            if (!closed) onChunk?.();
          }
          finish(controller.signal.aborted ? undefined : { kind: 'network' });
        } catch {
          finish(controller.signal.aborted ? undefined : { kind: 'network' });
        }
      })();
      return () => { controller.abort(); finish(); };
    },
  };
}
