// 裝置的一條 WebSocket（docs/tasks/skeleton.md 4a 第 4 點、5a 第 2 點）。
// - 斷線後重連：💡 1 秒起每次加倍、最多 30 秒，加上隨機的 0～50%；切回前景、網路恢復時馬上重連。頁面在背景時手機不重試；
//   電腦（retryHidden）💡 一分鐘試一次：視窗縮小時斷過線，到價提示照樣要響。
// - 握手失敗（連不上就關了）時問一次伺服器：回 401 就是配對撤銷了（api.ts 交給 onUnauthorized）。
// - 協定的版本和這個 App 不同：先拿到新版的外殼（update.ts），再重新載入一次；載入過還是不同就停下，顯示要更新。
// - 💡 每 10 秒送一次 ping：量來回時間、校正行情時鐘；伺服器 30 秒沒收到訊息會斷線。
import type { DeviceMessage, ServerMessage } from '@istock/sdk';
import { takeNewShell } from '../update.ts';
import * as api from './api.ts';

export const PROTOCOL_VERSION = 0;
const PING_MS = 10_000;
/** 在背景時隔多久重連一次（毫秒）。 */
export const HIDDEN_RETRY_MS = 60_000;
const RELOAD_FLAG = 'istock.protocol-reload';

export interface ConnectionEvents {
  onOpen(): void;
  onMessage(message: ServerMessage): void;
  onClose(): void;
  /** 協定的版本不合，重新載入也沒用。 */
  onIncompatible(): void;
}

export class Connection {
  #ws: WebSocket | undefined;
  #attempt = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #ping: ReturnType<typeof setInterval> | undefined;
  #stopped = false;
  #opened = false;
  readonly #events: ConnectionEvents;
  readonly #localNow: () => number;
  readonly #retryHidden: boolean;
  /** 下一次重連的時間（裝置的時鐘，毫秒）；沒排就是 undefined。 */
  retryAt: number | undefined;

  constructor(events: ConnectionEvents, localNow: () => number, retryHidden = false) {
    this.#events = events;
    this.#retryHidden = retryHidden;
    this.#localNow = localNow;
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') this.#now(); });
    window.addEventListener('online', () => this.#now());
  }

  get open(): boolean { return this.#ws?.readyState === WebSocket.OPEN && this.#opened; }

  start(): void {
    this.#stopped = false;
    this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
    clearInterval(this.#ping);
    this.#ws?.close(1000);
    this.#ws = undefined;
  }

  send(message: DeviceMessage): boolean {
    if (!this.open) return false;
    this.#ws!.send(JSON.stringify(message));
    return true;
  }

  /** 馬上重連（切回前景、網路恢復）。 */
  #now(): void {
    if (this.#stopped || this.#ws) return;
    clearTimeout(this.#timer);
    this.#attempt = 0;
    this.#connect();
  }

  #connect(): void {
    if (this.#stopped || this.#ws) return;
    this.retryAt = undefined;
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${scheme}//${location.host}/ws`);
    this.#ws = ws;
    this.#opened = false;
    let heard = false;
    ws.onmessage = (event) => {
      let message: ServerMessage;
      try { message = JSON.parse(String(event.data)) as ServerMessage; } catch { return; }
      if (message.type === 'hello') {
        if (message.protocol !== PROTOCOL_VERSION) { this.#incompatible(); return; }
        try { sessionStorage.removeItem(RELOAD_FLAG); } catch { /* 沒有 sessionStorage 也沒關係 */ }
        heard = true;
        this.#opened = true;
        this.#attempt = 0;
        this.#events.onMessage(message);
        this.#events.onOpen();
        clearInterval(this.#ping);
        this.#ping = setInterval(() => this.send({ type: 'ping', t: this.#localNow() }), PING_MS);
        this.send({ type: 'ping', t: this.#localNow() });
        return;
      }
      if (message.type === 'ping') { this.send({ type: 'pong', t: message.t }); return; }
      this.#events.onMessage(message);
    };
    ws.onclose = () => {
      if (this.#ws !== ws) return;
      this.#ws = undefined;
      this.#opened = false;
      clearInterval(this.#ping);
      this.#events.onClose();
      if (this.#stopped) return;
      // 握手就失敗：可能是撤銷了。問一次伺服器（回 401 時 api.ts 會處理）。
      if (!heard) api.pushKey().catch(() => undefined);
      this.#schedule();
    };
  }

  #schedule(): void {
    if (this.#stopped) return;
    const hidden = document.visibilityState !== 'visible';
    if (hidden && !this.#retryHidden) return; // 背景不重試，切回前景時 #now()
    const base = hidden ? HIDDEN_RETRY_MS : Math.min(30_000, 1000 * 2 ** this.#attempt);
    this.#attempt++;
    const delay = base * (1 + Math.random() * 0.5);
    this.retryAt = Date.now() + delay;
    this.#timer = setTimeout(() => this.#connect(), delay);
  }

  #incompatible(): void {
    let reloaded = false;
    try { reloaded = sessionStorage.getItem(RELOAD_FLAG) === '1'; } catch { /* 當成沒載入過 */ }
    this.stop();
    if (!reloaded) {
      try { sessionStorage.setItem(RELOAD_FLAG, '1'); } catch { /* 照樣重新載入 */ }
      void takeNewShell().finally(() => location.reload());
      return;
    }
    this.#events.onIncompatible();
  }
}
