// 事件匯流排：資料流、流水號與世代，以及每台裝置一個送出的佇列（docs/tasks/skeleton.md 3a 第 1 點、草案 1.6）。
// - 一條資料流是「同一檔、同一類型、同一個 session」，K 棒再加上 interval；sourceStatus 一個來源一條。
// - 流水號由這裡替每條資料流各編一套：同一個世代裡從 1 開始、每筆加 1；每台裝置收到的是同一套號碼。
//   K 棒留著的最新一根被較舊的那一根之後才推時換一個號（見 olderBar），佔一個沒送出的號：狀態的資料流跳號不用補（docs/plans/core-formats.md）。
// - 世代：匯流排建立時（伺服器啟動）每條資料流第一次出現就給一個；換日、向來源重新訂閱、來源斷線後重連時由呼叫的人換（renew）。
//   世代的寫法是「這次啟動的隨機代碼.第幾個」，重開伺服器之後不會和之前的撞在一起。
// - 換世代時，每台裝置佇列裡舊世代還沒送出的資料一律丟掉，接著排一則 reset（第 4 段的協定照這個送）。
// - 佇列：「狀態」每條資料流只留最新一筆（K 棒照 start：收完的每一根都留著）；逐筆成交（事件）一筆都不丟，
//   超過上限就把整個佇列清掉、標成溢出，交給呼叫的人斷線（第 4 段：裝置重連後照流水號補拿）。
// - 補拿（第 4 段 4a）：每條逐筆的資料流保留最近的 💡 2,000 筆（replay）；狀態的資料流留最新的一筆（latest，新訂的裝置先拿到它；K 棒是 start 最晚的那一根，見 olderBar）。
//   換世代時兩者都清掉。
//   只有裝置訂過的逐筆資料流才保留（裝置訂下去的那一刻開始留）：補拿只給重連的裝置補它訂過的那幾條，沒有裝置訂過的
//   （只為了自選股、到價提醒向來源訂的成交）留了也沒人拿。訂到 200 檔時全部都留，一筆約 340 位元組、40 萬筆約 140 MB
//   （記憶體那一串量的，docs/tasks/results/server-memory.md）。最後一台裝置不訂了（退訂、斷線、佇列溢出）那一刻起算，
//   再留 💡 5 分鐘（系統時鐘，和向來源退訂前保留的時間一樣）；中間有裝置再訂就不算了。到時間就丟掉（核心每次 tick 叫 sweep，
//   之後沒有成交、來源也退訂了一樣會丟），再有裝置訂就從那時重新開始留，之前的位置補不了、送 reset。
import { randomBytes } from 'node:crypto';
import type { MarketData } from '@istock/model';

/** 每條逐筆的資料流保留幾筆給重連的裝置補（💡）。 */
export const DEFAULT_RETAIN = 2000;
/** 最後一台裝置不訂了之後，保留區再留多久（💡 5 分鐘，系統時鐘毫秒）。 */
export const DEFAULT_RETAIN_IDLE_MS = 5 * 60_000;

export interface Delivery {
  type: 'data';
  stream: string;
  generation: string;
  seq: number;
  data: MarketData;
}
export interface ResetItem { type: 'reset'; stream: string; generation: string }
/** 匯流排廣播給每台裝置的控制訊息（例如「全市場快照有新版」）；同一個 key 只留最新一則。 */
export interface ControlItem { type: 'control'; key: string; message: unknown }
export type QueueItem = Delivery | ResetItem | ControlItem;

export interface StreamState { generation: string; seq: number }

/** 一筆資料屬於哪條資料流。 */
export function streamKey(data: MarketData): string {
  switch (data.type) {
    case 'trade':
    case 'book':
      return `${data.type}|${data.instrument}|${data.session ?? 'regular'}`;
    case 'bar':
      return `bar|${data.instrument}|${data.session ?? 'regular'}|${data.interval}`;
    case 'snapshot':
    case 'instrument':
    case 'instrumentDay':
      return `${data.type}|${data.instrument}|regular`;
    case 'sourceStatus':
      return `sourceStatus|${data.source}`;
  }
}

/** 資料流的鍵拆回類型與商品（sourceStatus 沒有商品）。 */
export function parseStreamKey(key: string): { type: string; instrument?: string } {
  const [type = '', second] = key.split('|');
  return type === 'sourceStatus' || second === undefined ? { type } : { type, instrument: second };
}

/** 逐筆成交是事件（一筆都不能丟），其餘都是狀態（只留最新一筆）。 */
const isEvent = (data: MarketData) => data.type === 'trade';
/** 逐筆成交的資料流（streamKey 的寫法）。 */
const isEventStream = (stream: string) => stream.startsWith('trade|');
/**
 * K 棒的資料流「最新的一筆」是 start 最晚的那一根：歷史 K 換掉前面幾分鐘、晚到的成交改了收完的那一根，都在形成中的那一根之後才推，
 * 照推的先後留的話，新訂的裝置先拿到舊的那一根，形成中的那一根（還沒寫進資料庫）要等這一檔下一筆成交或收完才看得到。
 */
const olderBar = (kept: Delivery | undefined, next: Delivery) => kept !== undefined && kept.generation === next.generation
  && kept.data.type === 'bar' && next.data.type === 'bar' && next.data.start < kept.data.start;

export interface ConsumerOptions {
  /** 佇列裡最多幾筆逐筆成交；超過就溢出（第 4 段 💡 10,000 筆）。 */
  maxEvents?: number;
  /** 佇列從空的變成有東西時呼叫（送出的那一邊照這個去拿）。 */
  onReadable?: () => void;
  /** 溢出時呼叫一次；之後這台裝置收不到任何東西，等呼叫的人斷線。 */
  onOverflow?: () => void;
}

export interface Consumer {
  /** 開始收一條資料流；回傳目前的世代與流水號（第 4 段的 subscribed 訊息）。 */
  subscribe(stream: string): StreamState;
  unsubscribe(stream: string): void;
  subscribed(stream: string): boolean;
  /** 拿出排在佇列裡的（照順序），最多 max 個。 */
  take(max?: number): QueueItem[];
  /** 佇列裡有幾個（狀態被新的蓋掉的不算）。 */
  readonly size: number;
  /** 佇列裡有幾筆逐筆成交。 */
  readonly events: number;
  readonly overflowed: boolean;
  detach(): void;
}

export type Replay = { ok: true; items: Delivery[] } | { ok: false };

export interface Bus {
  readonly bootId: string;
  /**
   * 逐筆的資料流從 afterSeq 之後補：世代相同、而且 afterSeq 之後的每一筆都還留著才補（可能是空的：沒有漏掉的）；
   * 否則 ok 是 false（呼叫的人送 reset）。
   */
  replay(stream: string, generation: string, afterSeq: number): Replay;
  /** 狀態的資料流最新的一筆（這個世代的；K 棒是 start 最晚的那一根，流水號是這條資料流目前的流水號）。 */
  latest(stream: string): Delivery | undefined;
  /** 編流水號、送進每台收這條資料流的裝置的佇列；回傳編好號的那一筆。 */
  publish(data: MarketData): Delivery;
  /** 換世代：流水號從 1 重新開始，裝置佇列裡這幾條資料流舊世代的資料丟掉、排一則 reset。回傳換了的資料流。 */
  renew(streams: Iterable<string>): string[];
  /** 換掉符合條件的每一條已經有的資料流的世代。 */
  renewWhere(match: (stream: string) => boolean): string[];
  /** 丟掉沒有裝置訂著超過 retainIdleMs 的保留區（核心每次 tick 叫；一秒最多真的看一次）。 */
  sweep(): void;
  /** 現在有幾條逐筆的資料流有保留區（測試用）。 */
  retainedStreams(): number;
  stream(key: string): StreamState | undefined;
  streams(): string[];
  broadcast(key: string, message: unknown): void;
  attach(options?: ConsumerOptions): Consumer;
}

/** 環狀的保留區：最近的 capacity 筆。 */
class Ring {
  #items: (Delivery | undefined)[] = [];
  #next = 0;
  #size = 0;
  readonly #capacity: number;
  /** 沒有裝置訂著的起點（系統時鐘毫秒）；有裝置訂著是 undefined。 */
  idleSince: number | undefined;
  // 陣列跟著放進去的筆數長大，不一開始就配滿：剛訂下去、成交少的那幾條不佔 2,000 格。
  constructor(capacity: number) { this.#capacity = capacity; }
  push(item: Delivery) {
    if (this.#items.length < this.#capacity) { this.#items.push(item); this.#size = this.#items.length; this.#next = this.#size % this.#capacity; return; }
    this.#items[this.#next] = item;
    this.#next = (this.#next + 1) % this.#items.length;
    this.#size = Math.min(this.#size + 1, this.#items.length);
  }
  /** 照順序拿出所有留著的。 */
  all(): Delivery[] {
    const out: Delivery[] = [];
    const cap = this.#items.length;
    for (let i = 0; i < this.#size; i++) out.push(this.#items[(this.#next - this.#size + i + cap) % cap]!);
    return out;
  }
}

export interface BusOptions {
  bootId?: string;
  /** 💡 每條逐筆的資料流保留幾筆給補拿，預設 2,000。 */
  retain?: number;
  /** 最後一台裝置不訂了之後保留區再留多久（毫秒），預設 5 分鐘。 */
  retainIdleMs?: number;
  /** 系統時鐘（毫秒），測試用。 */
  now?: () => number;
}

export function createBus(options: BusOptions = {}): Bus {
  const bootId = options.bootId ?? randomBytes(4).toString('hex');
  const retain = Math.max(1, options.retain ?? DEFAULT_RETAIN);
  const retainIdleMs = options.retainIdleMs ?? DEFAULT_RETAIN_IDLE_MS;
  const now = options.now ?? Date.now;
  const rings = new Map<string, Ring>();
  /** 沒有裝置訂著超過 retainIdleMs（從最後一台不訂的那一刻起算）。 */
  const expired = (ring: Ring) => ring.idleSince !== undefined && now() - ring.idleSince >= retainIdleMs;
  /** 有裝置訂著的逐筆資料流：還沒有保留區（或已經過期）就開一個（從這一刻開始留）；有的話不再算閒置。 */
  const startRing = (stream: string) => {
    if (!isEventStream(stream)) return;
    const ring = rings.get(stream);
    if (ring && !expired(ring)) ring.idleSince = undefined;
    else rings.set(stream, new Ring(retain));
  };
  /** 一條資料流少了一台裝置：沒有裝置訂著了就從現在開始算閒置。 */
  const released = (stream: string) => {
    if (listeners.get(stream)?.size) return;
    const ring = rings.get(stream);
    if (ring) ring.idleSince ??= now();
  };
  let lastSweep = -Infinity;
  const latestOf = new Map<string, Delivery>();
  let counter = 0;
  const nextGeneration = () => `${bootId}.${++counter}`;
  const states = new Map<string, StreamState>();
  const listeners = new Map<string, Set<ConsumerImpl>>();
  const consumers = new Set<ConsumerImpl>();

  const state = (key: string) => {
    let s = states.get(key);
    if (!s) { s = { generation: nextGeneration(), seq: 0 }; states.set(key, s); }
    return s;
  };

  class ConsumerImpl implements Consumer {
    #items: (QueueItem | undefined)[] = [];
    #head = 0;
    #live = 0;
    #events = 0;
    /** 只留最新一筆的鍵 → 在 #items 裡的位置。 */
    #latest = new Map<string, number>();
    #streams = new Set<string>();
    #overflowed = false;
    #detached = false;
    readonly #options: ConsumerOptions;
    constructor(opts: ConsumerOptions) { this.#options = opts; }

    get size() { return this.#live; }
    get events() { return this.#events; }
    get overflowed() { return this.#overflowed; }

    subscribe(stream: string) {
      if (!this.#detached && !this.#overflowed) {
        this.#streams.add(stream);
        let set = listeners.get(stream);
        if (!set) { set = new Set(); listeners.set(stream, set); }
        set.add(this);
        startRing(stream);
      }
      const s = state(stream);
      return { generation: s.generation, seq: s.seq };
    }

    unsubscribe(stream: string) {
      this.#streams.delete(stream);
      listeners.get(stream)?.delete(this);
      released(stream);
      this.#drop((item) => item.type !== 'control' && item.stream === stream);
    }

    subscribed(stream: string) { return this.#streams.has(stream); }

    push(item: QueueItem) {
      if (this.#detached || this.#overflowed) return;
      const latestKey = item.type === 'control' ? `control|${item.key}`
        : item.type === 'data' && !isEvent(item.data) ? (item.data.type === 'bar' ? `${item.stream}@${item.data.start}` : item.stream)
          : undefined;
      if (latestKey !== undefined) {
        const at = this.#latest.get(latestKey);
        if (at !== undefined && this.#items[at]) {
          // 通知換成新的，位置不動：說的是伺服器現在的樣子，早一點知道沒關係；往後挪的話，換日的通知會排到新的一天的成交後面。
          if (item.type === 'control') { this.#items[at] = item; return; }
          this.#items[at] = undefined; this.#live--;
        }
        this.#latest.set(latestKey, this.#items.length);
      }
      if (item.type === 'data' && isEvent(item.data)) {
        if (this.#events >= (this.#options.maxEvents ?? Infinity)) { this.#overflow(); return; }
        this.#events++;
      }
      const wasEmpty = this.#live === 0;
      this.#items.push(item);
      this.#live++;
      if (wasEmpty) this.#options.onReadable?.();
    }

    take(max = Infinity) {
      const out: QueueItem[] = [];
      while (this.#head < this.#items.length && out.length < max) {
        const index = this.#head++;
        const item = this.#items[index];
        if (!item) continue;
        this.#items[index] = undefined;
        this.#live--;
        if (item.type === 'data' && isEvent(item.data)) this.#events--;
        out.push(item);
      }
      this.#compact();
      return out;
    }

    /** 換世代時丟掉這幾條資料流的舊資料，再排 reset。 */
    renewed(streams: readonly string[]) {
      const mine = streams.filter((s) => this.#streams.has(s));
      if (!mine.length) return;
      const set = new Set(mine);
      this.#drop((item) => item.type !== 'control' && set.has(item.stream));
      for (const stream of mine) this.push({ type: 'reset', stream, generation: state(stream).generation });
    }

    detach() {
      this.#detached = true;
      for (const stream of this.#streams) { listeners.get(stream)?.delete(this); released(stream); }
      this.#streams.clear();
      this.#clear();
      consumers.delete(this);
    }

    #drop(match: (item: QueueItem) => boolean) {
      for (let i = this.#head; i < this.#items.length; i++) {
        const item = this.#items[i];
        if (!item || !match(item)) continue;
        this.#items[i] = undefined;
        this.#live--;
        if (item.type === 'data' && isEvent(item.data)) this.#events--;
      }
      this.#compact();
    }

    #clear() {
      this.#items = [];
      this.#head = 0;
      this.#live = 0;
      this.#events = 0;
      this.#latest.clear();
    }

    #overflow() {
      this.#overflowed = true;
      this.#clear();
      for (const stream of this.#streams) { listeners.get(stream)?.delete(this); released(stream); }
      this.#options.onOverflow?.();
    }

    /** 拿掉前面已經拿走的格子，位置的對照跟著重算。 */
    #compact() {
      if (this.#live === 0) { this.#clear(); return; }
      if (this.#head < 1024 || this.#head < this.#items.length / 2) return;
      const items: (QueueItem | undefined)[] = [];
      const latest = new Map<string, number>();
      const back = new Map<number, string>();
      for (const [key, at] of this.#latest) back.set(at, key);
      for (let i = this.#head; i < this.#items.length; i++) {
        const item = this.#items[i];
        if (!item) continue;
        const key = back.get(i);
        if (key !== undefined) latest.set(key, items.length);
        items.push(item);
      }
      this.#items = items;
      this.#head = 0;
      this.#latest = latest;
    }
  }

  const renew = (streams: Iterable<string>) => {
    const list = [...new Set(streams)];
    for (const key of list) {
      states.set(key, { generation: nextGeneration(), seq: 0 });
      rings.delete(key);
      latestOf.delete(key);
      // 還有裝置訂著的：新的世代從 0 開始留（裝置收到 reset 之後的位置就是 0）。
      if (listeners.get(key)?.size) startRing(key);
    }
    for (const consumer of consumers) consumer.renewed(list);
    return list;
  };

  return {
    bootId,
    publish(data) {
      const stream = streamKey(data);
      const s = state(stream);
      s.seq++;
      const delivery: Delivery = { type: 'data', stream, generation: s.generation, seq: s.seq, data: { ...data, seq: s.seq } };
      if (isEvent(data)) {
        const ring = rings.get(stream);
        if (ring) {
          // 沒有裝置訂著超過 retainIdleMs 就丟掉（之後補不了，送 reset）；保留區要嘛每一筆都有、要嘛整個不在，不會中間缺一段。
          if (expired(ring)) rings.delete(stream);
          else ring.push(delivery);
        }
      } else {
        const kept = latestOf.get(stream);
        // 較舊的那一根之後才推：留著的那一根換一個新的流水號（沒送給任何裝置，只是佔一個號碼），新訂的裝置收到的
        // 流水號才不會比 subscribed 帶的舊（狀態的流水號只往前）。
        if (kept && olderBar(kept, delivery)) {
          s.seq++;
          latestOf.set(stream, { ...kept, seq: s.seq, data: { ...kept.data, seq: s.seq } });
        } else latestOf.set(stream, delivery);
      }
      for (const consumer of listeners.get(stream) ?? []) consumer.push(delivery);
      return delivery;
    },
    replay(stream, generation, afterSeq) {
      const s = states.get(stream);
      if (!s || s.generation !== generation || !Number.isSafeInteger(afterSeq) || afterSeq < 0 || afterSeq > s.seq) return { ok: false };
      if (afterSeq === s.seq) return { ok: true, items: [] };
      const ring = rings.get(stream);
      if (ring && expired(ring)) rings.delete(stream);
      // 只看這個世代的（換世代時保留區已經清掉；這裡再擋一次，不跨世代接起來）。
      const kept = (rings.get(stream)?.all() ?? []).filter((d) => d.generation === generation);
      const first = kept[0];
      // afterSeq 的下一筆要還留著。
      if (!first || first.seq > afterSeq + 1) return { ok: false };
      return { ok: true, items: kept.filter((d) => d.seq > afterSeq) };
    },
    latest: (stream) => latestOf.get(stream),
    renew,
    renewWhere: (match) => renew([...states.keys()].filter(match)),
    sweep() {
      const t = now();
      // 時鐘往回調（手動校時）：不等它追上上次的時間，照常看；已經沒人訂的都從現在重算 5 分鐘（調回去多少都一樣）。
      const wentBack = t < lastSweep;
      if (!wentBack && t - lastSweep < 1000) return;
      lastSweep = t;
      for (const [stream, ring] of rings) {
        if (ring.idleSince !== undefined && (wentBack || ring.idleSince > t)) ring.idleSince = t;
        if (expired(ring)) rings.delete(stream);
      }
    },
    retainedStreams: () => rings.size,
    stream: (key) => {
      const s = states.get(key);
      return s && { generation: s.generation, seq: s.seq };
    },
    streams: () => [...states.keys()],
    broadcast(key, message) {
      for (const consumer of consumers) consumer.push({ type: 'control', key, message });
    },
    attach(opts = {}) {
      const consumer = new ConsumerImpl(opts);
      consumers.add(consumer);
      return consumer;
    },
  };
}
