// 裝置上的線接上主程式（畫線第 4 段，backlog「store 還沒接上主程式」）：整個 App 一份 store，K 線圖每張共用。
// - 通道（DeviceData.drawings()）的事件照第 2 段的約定接：連線斷了叫 disconnected()；連上時主程式在能送的同一個同步區段裡叫 open，
//   這裡馬上（不隔 await）叫 connected()，上一條連線沒結果的指令才會比之後新下的先送。
// - 整份（GET /api/drawings）拿不到時，還連著就隔一段時間再拿（💡 5 秒起加倍、最多 60 秒）；斷線就停，下次連上重來。
// - 存在裝置上（IndexedDB，名稱由主程式給）：同一個瀏覽器開兩個分頁時，同一時間只讓一個分頁寫存檔（Web Locks）。
//   拿不到鎖的分頁先只放記憶體；等到鎖（另一頁關了），把那一頁存的接過來（store.adopt：排隊的指令、較新的線），再存、再送。
//   瀏覽器沒有 Web Locks 時照一個分頁做（舊的 Safari；兩頁同時離線畫線，後存的蓋掉先存的）。
// - 線的內容、在哪幾檔畫了線不寫 console；錯誤只記種類。
import type { DrawingChange, DrawingChannel, DrawingResult } from '@istock/sdk';
import { openDrawingDatabase } from './store/idb.ts';
import type { DrawingDatabase } from './store/idb.ts';
import { DrawingStore } from './store/store.ts';
import type { DrawingPersistence, DrawingTransport, SavedDrawings } from './store/store.ts';
import { syncPerf } from './perf.ts';

const REFRESH_FIRST_MS = 5000;
const REFRESH_MAX_MS = 60_000;

export interface SyncOptions {
  /** 開資料庫（測試換成記憶體的）。 */
  openDatabase?: (name: string) => Promise<DrawingDatabase>;
  /** Web Locks（測試換成假的；沒有時照一個分頁做）。 */
  locks?: LockManager | undefined;
  /** 整份拿不到時第一次隔多久再拿（毫秒）；之後每次加倍，最多 refreshMaxMs。 */
  refreshMs?: number;
  refreshMaxMs?: number;
  /** 伺服器出錯之後隔多久重送（毫秒，給 store）。 */
  retryMs?: number;
  /** 伺服器的時鐘（epoch 微秒，DeviceData.now()）：記別台改的線多久推到這台（perf.ts 的 syncPerf）。沒給就不記。 */
  serverNow?: () => number;
}

export interface SharedStore {
  readonly store: DrawingStore;
  /** 不再用（測試）：取消登記、停掉重拿。 */
  close(): void;
}

const shared = new WeakMap<DrawingChannel, Promise<SharedStore>>();

/** 這個通道的那一份 store（第一次叫的時候開）。 */
export function sharedStore(channel: DrawingChannel, options: SyncOptions = {}): Promise<SharedStore> {
  let p = shared.get(channel);
  if (!p) {
    p = openShared(channel, options);
    shared.set(channel, p);
  }
  return p;
}

async function openShared(channel: DrawingChannel, options: SyncOptions): Promise<SharedStore> {
  let db: DrawingDatabase | undefined;
  if (channel.storageName) {
    try { db = await (options.openDatabase ?? openDrawingDatabase)(channel.storageName); } catch { db = undefined; /* 隱私模式：只放記憶體 */ }
  }
  const locks = 'locks' in options ? options.locks : (globalThis.navigator as Navigator | undefined)?.locks;
  let owned = !db || !locks;
  if (db && locks) {
    // 先問一次拿不拿得到（拿得到就照平常開）；拿不到就排隊等，等到時再接過來
    owned = await new Promise<boolean>((resolve) => {
      void locks.request(lockName(channel.storageName!), { ifAvailable: true }, (lock) => {
        resolve(lock !== null);
        return lock ? new Promise<void>(() => { /* 一直拿著，分頁關掉才放 */ }) : undefined;
      }).catch(() => resolve(true));
    });
  }
  const gate: DrawingPersistence | undefined = db && {
    load: () => (owned ? db.load() : Promise.resolve(undefined)),
    save: (state: SavedDrawings) => (owned ? db.save(state) : Promise.resolve()),
  };
  // 量同步（畫線第 7 段）：送出的時間記著，回覆來了算來回；自己剛改的那幾條推回來時不算「別台改的」
  const sentAt = new Map<string, number>();
  /** 自己送出、推回來之前的線（編號 → 指令編號）：推回來那一次不算別台改的；被拒絕（不會推回來）時拿掉。 */
  const mine = new Map<string, string>();
  const transport: DrawingTransport = {
    send: (message) => {
      const ok = channel.send(message);
      if (ok) {
        const now = performance.now();
        if (sentAt.size > 500) sentAt.clear();
        if (mine.size > 500) mine.clear();
        sentAt.set(message.opId, now);
        const c = message.command;
        mine.set(c.op === 'create' || c.op === 'update' ? c.drawing.id : c.id, message.opId);
      }
      return ok;
    },
    fetchAll: () => channel.fetchAll(),
    fetchDeleted: () => channel.fetchDeleted(),
  };
  const onResult = (opId: string | null, result: DrawingResult) => {
    if (!result?.ok) for (const [id, op] of mine) if (op === opId) mine.delete(id);
    const t = opId === null ? undefined : sentAt.get(opId);
    if (t === undefined) return;
    sentAt.delete(opId!);
    syncPerf.add('acked', performance.now() - t);
  };
  const onChange = (change: DrawingChange) => {
    for (const x of Array.isArray(change?.deleted) ? change.deleted : []) mine.delete(x?.id);
    if (!options.serverNow || !Array.isArray(change?.drawings)) return;
    const now = options.serverNow();
    for (const d of change.drawings) {
      if (typeof d?.updatedAt !== 'number') continue;
      if (mine.delete(d.id)) continue;
      syncPerf.add('received', (now - d.updatedAt) / 1000);
    }
  };
  const store = await DrawingStore.open({ transport, persistence: gate, ...(options.retryMs === undefined ? {} : { retryMs: options.retryMs }) });
  if (db && locks && !owned) {
    void locks.request(lockName(channel.storageName!), () => {
      owned = true;
      void db.load().then((saved) => {
        store.adopt(saved);
        if (channel.open) store.resend();
      }, () => store.adopt(undefined));
      return new Promise<void>(() => { /* 一直拿著 */ });
    }).catch(() => undefined);
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let wait = options.refreshMs ?? REFRESH_FIRST_MS;
  let generation = 0;
  const stopRefresh = () => { clearTimeout(timer); timer = undefined; };
  const afterFetch = (ok: boolean, gen: number) => {
    if (ok || gen !== generation || !channel.open) return;
    stopRefresh();
    timer = setTimeout(() => {
      timer = undefined;
      if (gen !== generation || !channel.open) return;
      void store.refresh().then((again) => afterFetch(again, gen));
    }, wait);
    wait = Math.min(wait * 2, options.refreshMaxMs ?? REFRESH_MAX_MS);
  };
  const connect = () => {
    generation++;
    stopRefresh();
    wait = options.refreshMs ?? REFRESH_FIRST_MS;
    const gen = generation;
    // 不隔 await：connected() 一開頭就同步重送沒結果的指令
    void store.connected().then((ok) => afterFetch(ok, gen));
  };
  const off = channel.listen({
    open: connect,
    close: () => { generation++; stopRefresh(); store.disconnected(); },
    result: (opId, result) => { onResult(opId, result); store.result(opId, result); },
    change: (change) => { try { onChange(change); } catch { /* 量不到就算了，不擋變動 */ } store.applyChange(change); },
  });
  if (channel.open) connect();
  return { store, close: () => { off(); generation++; stopRefresh(); db?.close(); } };
}

const lockName = (storageName: string) => `${storageName}/store`;
