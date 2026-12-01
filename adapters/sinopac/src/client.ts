// 連本機的 `shioaji` 程式（docs/tasks/skeleton.md 6a 第 3 點、6-2）：
// - 只呼叫允許清單（wire.ts 的 ALLOWED）裡的「方法加路徑」；清單外的在送出之前就拒絕（不送）。
// - 認證是每個請求的標頭放「金鑰:密鑰」（〈平台事實〉）：請求的標頭一律不寫進 log，錯誤也不帶請求的內容與回應的內文
//   （只帶狀態碼與路徑）。
// - 只連 127.0.0.1。
import { isAllowed } from './wire.ts';

export type ClientError =
  | { kind: 'refused' } // 不在允許清單裡（沒有送出）
  | { kind: 'http'; status: number; code?: string | undefined }
  | { kind: 'network' }
  | { kind: 'timeout' }
  | { kind: 'format' };

export type ClientResult<T> = { ok: true; value: T } | { ok: false; error: ClientError };

export interface ShioajiClientOptions {
  port: number;
  /** 「金鑰:密鑰」；只在請求的標頭裡。 */
  auth: () => string;
  timeoutMs?: number;
  /** 測試換掉；預設是全域的 fetch。 */
  fetch?: typeof fetch;
}

export interface SseEvent { event: string; data: string }

export interface ShioajiClient {
  get<T>(path: string, query?: Record<string, string | number>): Promise<ClientResult<T>>;
  post<T>(path: string, body: unknown): Promise<ClientResult<T>>;
  /** 打開 SSE：每個事件呼叫 onEvent；連線斷了呼叫 onClose。回傳關掉它的函式。 */
  stream(path: string, onEvent: (event: SseEvent) => void, onClose: (error?: ClientError) => void): () => void;
}

export function createShioajiClient(options: ShioajiClientOptions): ShioajiClient {
  const base = `http://127.0.0.1:${options.port}`;
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const headers = (json: boolean): Record<string, string> => ({
    Authorization: `Bearer ${options.auth()}`,
    Accept: json ? 'application/json' : 'text/event-stream',
    ...(json ? { 'Content-Type': 'application/json' } : {}),
  });

  const call = async <T>(method: 'GET' | 'POST', path: string, url: string, body?: unknown): Promise<ClientResult<T>> => {
    if (!isAllowed(method, path)) return { ok: false, error: { kind: 'refused' } };
    let response: Response;
    try {
      response = await doFetch(url, {
        method, headers: headers(true), signal: AbortSignal.timeout(timeoutMs),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      return { ok: false, error: { kind: (error as Error)?.name === 'TimeoutError' ? 'timeout' : 'network' } };
    }
    let text: string;
    try { text = await response.text(); } catch { return { ok: false, error: { kind: 'network' } }; }
    if (!response.ok) {
      // 錯誤的內文只取一個代碼欄位（不帶訊息：訊息可能把請求的內容帶回來）。
      let code: string | undefined;
      try { const value = JSON.parse(text) as { code?: unknown }; if (typeof value.code === 'string' && /^[\w.-]{1,40}$/.test(value.code)) code = value.code; } catch { /* 不是 JSON */ }
      return { ok: false, error: { kind: 'http', status: response.status, code } };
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
    stream(path, onEvent, onClose) {
      const controller = new AbortController();
      if (!isAllowed('GET', path)) { queueMicrotask(() => onClose({ kind: 'refused' })); return () => {}; }
      let closed = false;
      const finish = (error?: ClientError) => { if (!closed) { closed = true; onClose(error); } };
      void (async () => {
        let response: Response;
        try {
          response = await doFetch(`${base}${path}`, { method: 'GET', headers: headers(false), signal: controller.signal });
        } catch {
          finish(controller.signal.aborted ? undefined : { kind: 'network' });
          return;
        }
        if (!response.ok || !response.body) { finish({ kind: 'http', status: response.status }); return; }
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
