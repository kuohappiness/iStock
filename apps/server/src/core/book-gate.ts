// 買賣價送裝置之前先合併（docs/tasks/us-stocks.md 第 1 段第 10 點）：市場規則寫了 booksPerSecond 的（美股的買賣價一秒一百多筆），
// 每一檔每秒最多送那麼多次，中間的只留最新的一筆，停下來時最後一筆一定送到。沒寫的市場每一筆照送。
// 只管送裝置的：伺服器自己（快照、到價提醒）照樣用每一筆。逐筆成交不經過這裡，一筆都不合併。
import type { Book, Micros } from '@istock/model';

export interface BookGateOptions {
  /** 這一檔每秒最多幾次；undefined 是不限。 */
  perSecond(instrument: string): number | undefined;
  publish(book: Book): void;
  /** 系統時鐘。 */
  now: () => Micros;
}

export function createBookGate({ perSecond, publish, now }: BookGateOptions) {
  /** 每一條（商品與 session）上一次送的時間、還沒送的那一筆。 */
  const lines = new Map<string, { gap: Micros; sentAt: Micros; waiting: Book | undefined }>();
  const waiting = new Set<string>();
  /** 時鐘往回調的馬上送，不等它追上來。 */
  const due = (line: { gap: Micros; sentAt: Micros }, at: Micros) => at - line.sentAt >= line.gap || at < line.sentAt;

  return {
    offer(book: Book) {
      const rate = perSecond(book.instrument);
      if (rate === undefined) { publish(book); return; }
      const key = `${book.instrument}|${book.session ?? 'regular'}`;
      let line = lines.get(key);
      if (!line) { line = { gap: Math.ceil(1_000_000 / rate), sentAt: -Infinity, waiting: undefined }; lines.set(key, line); }
      const at = now();
      if (due(line, at)) { line.sentAt = at; line.waiting = undefined; waiting.delete(key); publish(book); return; }
      line.waiting = book;
      waiting.add(key);
    },
    /** 時間到了、還沒送的送出去（核心每次 tick 叫）。 */
    flush() {
      if (!waiting.size) return;
      const at = now();
      for (const key of waiting) {
        const line = lines.get(key)!;
        if (!due(line, at)) continue;
        const book = line.waiting!;
        line.sentAt = at;
        line.waiting = undefined;
        waiting.delete(key);
        publish(book);
      }
    },
    /** 換世代（換日、改算日期、重連）：這幾檔還沒送的是舊的，丟掉。只有重訂時不丟：等著的那一筆最多早 0.3 秒，照樣是真的。 */
    drop(match: (instrument: string) => boolean) {
      for (const key of waiting) if (match(key.slice(0, key.indexOf('|')))) { lines.get(key)!.waiting = undefined; waiting.delete(key); }
    },
  };
}
