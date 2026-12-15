// 同時只跑一次的工作（全市場快照、整份自選股；PR #234 第 3、4 輪）。只放純邏輯，Node 的單元測試也跑得到。

/**
 * 同時只跑一次：跑的途中又被叫，等這一次跑完再跑一次，途中叫的幾次合成一次。每次叫只等「叫了之後才開始的那一次」
 * （不等後面再排進來的，不會被一直來的通知拖住）；那一次失敗了，等它的都拿到同一個錯，排在後面的照樣跑。
 * `skip()` 為真（例如已經停下來）時，排著的不跑、直接當成做完。
 */
export class Coalesced {
  #queue: { resolve: () => void; reject: (error: unknown) => void }[] = [];
  #running = false;
  readonly #task: () => Promise<void>;
  readonly #skip: () => boolean;

  constructor(task: () => Promise<void>, skip: () => boolean = () => false) {
    this.#task = task;
    this.#skip = skip;
  }

  run(): Promise<void> {
    const waiting = new Promise<void>((resolve, reject) => this.#queue.push({ resolve, reject }));
    if (!this.#running) void this.#pump();
    return waiting;
  }

  async #pump(): Promise<void> {
    this.#running = true;
    try {
      while (this.#queue.length) {
        const batch = this.#queue;
        this.#queue = [];
        if (this.#skip()) { for (const w of batch) w.resolve(); continue; }
        try {
          await this.#task();
          for (const w of batch) w.resolve();
        } catch (error) {
          for (const w of batch) w.reject(error);
        }
      }
    } finally {
      this.#running = false;
    }
  }
}
