// 刪除群組、移除股票的 10 秒復原（docs/tasks/first-release-batch1.md 3b 第 2 點；docs/tasks/watchlist-editing.md 第 1 段第 3 點）：
// 不碰 DOM、不碰網路，Node 的測試直接跑（apps/web/tests/pending-delete.test.ts）。
// - 使用者確認之後，畫面先把要刪的藏起來（hidden），刪除的指令 💡 10 秒後才送；按復原就不送。
// - 10 秒到了、離開那一頁或 App 切到背景時（flushAll）馬上送。App 在這 10 秒內被關掉的，指令沒送出去、群組還在：往安全的那邊錯。
// - 送出去之後、回應到之前還是藏著；伺服器拒絕（例如另一台剛加了一檔，revision 舊了）或送不出去就再出現。
import type { WatchlistResult } from '@istock/sdk';

/** 💡 確認刪除之後多久才真的送出。 */
export const UNDO_MS = 10_000;

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

/** 刪除的結局：sent 是指令有沒有送出去（按了復原的是 false，reason 是 undone）。 */
export interface DeleteOutcome extends WatchlistResult { sent: boolean }

export interface PendingDeleteHandle {
  /** 還沒送出去才復原得了；回傳有沒有復原。 */
  undo(): boolean;
  /** 不等 10 秒，現在就送。 */
  sendNow(): void;
  readonly outcome: Promise<DeleteOutcome>;
}

interface Item<P> { payload: P; timer: unknown; sent: boolean; resolve: (outcome: DeleteOutcome) => void; outcome: Promise<DeleteOutcome> }

/** 等著送的一筆：key 是哪一筆（群組 id 或一批移除的編號），payload 是送的時候要帶的（群組的 revision、移除哪幾檔）。 */
export class PendingDeletes<P = number> {
  readonly #items = new Map<string, Item<P>>();
  readonly #send: (key: string, payload: P) => Promise<WatchlistResult>;
  readonly #onChange: () => void;
  readonly #timers: Timers;
  readonly #cancelQueued: ((payload: P) => boolean) | undefined;

  /**
   * send：真的送出刪除的指令；onChange：藏起來或又出現的群組變了（畫面重畫）。
   * cancelQueued：時間到、交給 send 了，但 send 還排在別的後面、沒真的送出時，復原問它；它答應（之後 send 什麼都不送）就照復原算
   * （自選股第 5 段，backlog 第 1 段排過來的「排在後面、還沒開始的那一批按復原說已經送出去了」）。
   */
  constructor(send: (key: string, payload: P) => Promise<WatchlistResult>, onChange: () => void, timers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) }, cancelQueued?: (payload: P) => boolean) {
    this.#send = send;
    this.#onChange = onChange;
    this.#timers = timers;
    this.#cancelQueued = cancelQueued;
  }

  /** 這個群組現在要藏起來（等著送、或送了還沒回應）。 */
  hidden(groupId: string): boolean { return this.#items.has(groupId); }

  /** 等著送、或送了還沒回應的每一筆（sent：已經送出去了，復原不了）。 */
  *entries(): IterableIterator<{ key: string; payload: P; sent: boolean }> {
    for (const [key, item] of this.#items) yield { key, payload: item.payload, sent: item.sent };
  }

  /** 確認刪除：藏起來，UNDO_MS 後送。同一個 key 已經在等的，照原本的那一次（不重來一次 10 秒）。 */
  schedule(groupId: string, payload: P): PendingDeleteHandle {
    let item = this.#items.get(groupId);
    if (!item) {
      let resolve!: (outcome: DeleteOutcome) => void;
      const outcome = new Promise<DeleteOutcome>((r) => { resolve = r; });
      item = { payload, timer: undefined, sent: false, resolve, outcome };
      const it = item;
      item.timer = this.#timers.set(() => this.#flush(groupId, it), UNDO_MS);
      this.#items.set(groupId, item);
      this.#onChange();
    }
    const it = item;
    return {
      undo: () => {
        if (this.#items.get(groupId) !== it) return false;
        if (it.sent && !this.#cancelQueued?.(it.payload)) return false;
        this.#timers.clear(it.timer);
        this.#items.delete(groupId);
        this.#onChange();
        it.resolve({ ok: false, reason: 'undone', sent: false });
        return true;
      },
      sendNow: () => this.#flush(groupId, it),
      outcome: it.outcome,
    };
  }

  /** 離開那一頁、切到背景：等著的全部現在送。 */
  flushAll(): void {
    for (const [groupId, item] of [...this.#items]) this.#flush(groupId, item);
  }

  #flush(groupId: string, item: Item<P>): void {
    if (item.sent || this.#items.get(groupId) !== item) return;
    item.sent = true;
    this.#timers.clear(item.timer);
    const done = (result: WatchlistResult) => {
      if (this.#items.get(groupId) === item) this.#items.delete(groupId);
      this.#onChange();
      item.resolve({ ...result, sent: true });
    };
    this.#send(groupId, item.payload).then(done, () => done({ ok: false, reason: '沒有送出去' }));
  }
}
