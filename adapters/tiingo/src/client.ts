// 對 Tiingo 的請求（docs/tasks/us-stocks.md 第 4 段）。
// - 一檔一個請求：GET /tiingo/daily/<代號>/prices?startDate=YYYY-MM-DD&format=json&resampleFreq=daily，不給 startDate 只回最新一天。
//   網址、參數與標頭的寫法出自官方文件〈End-of-Day〉（https://www.tiingo.com/documentation/end-of-day）；雲端連不上官網，
//   照開放原始碼的 Python 套件 tiingo 0.16.1（restclient.py、api.py）對過。
// - **金鑰只放在 Authorization 標頭**，不放網址；錯誤只有種類，不帶網址、標頭與回應的內容，寫 log 或顯示時不會漏出去。
//   不跟著轉址走（redirect: 'error'）：金鑰不會被送到別的網站。
// - 請求裡只有代號與日期；User-Agent 用一般的名稱，不帶使用者或電腦的資訊。
export const HOST = 'https://api.tiingo.com';
export const USER_AGENT = 'Mozilla/5.0 (compatible; istock-history/0.1)';
/** 💡 一次請求（含讀完內容）最多等多久。 */
export const TIMEOUT_MS = 60_000;
/** 💡 回應最多多大：六十多年的日 K 約一萬六千列、一列約 250 位元組。 */
export const MAX_BYTES = 16_000_000;

/**
 * badKey 金鑰不對（401、403）；notFound 沒有這個代號（404）；limited 額度用完（429）；
 * network 連不上、逾時或伺服器出錯；format 回應看不懂。401、403、404 的分法沒有在官方文件讀到，握手時確認。
 */
export type FailureKind = 'badKey' | 'notFound' | 'limited' | 'network' | 'format';

const TEXT: Record<FailureKind, string> = {
  badKey: 'Tiingo 說金鑰不對', notFound: 'Tiingo 沒有這個代號', limited: 'Tiingo 的額度用完了', network: 'Tiingo 連不上', format: 'Tiingo 的回應看不懂',
};

export class TiingoError extends Error {
  override name = 'TiingoError';
  readonly kind: FailureKind;
  /** 失敗之前收了多少位元組（一樣算進每月的流量）。 */
  readonly bytes: number;
  constructor(kind: FailureKind, bytes = 0) {
    super(TEXT[kind]);
    this.kind = kind;
    this.bytes = bytes;
  }
}

export type FetchLike = (url: string, init: { headers: Record<string, string>; redirect: 'error'; signal: AbortSignal }) => Promise<Pick<Response, 'status' | 'body'>>;

/**
 * 我們的代號（永豐的寫法）換成 Tiingo 的：股別的點換成減號（BRK.A → BRK-A），特別股的減號換成 -P-（ABR-D → ABR-P-D）。
 * 出處：官方文件〈Symbology〉（https://www.tiingo.com/documentation/appendix/symbology；雲端只看得到搜尋的摘要，握手時各查一檔確認）。
 */
export const tickerOf = (symbol: string): string => symbol.replace('-', '-P-').replaceAll('.', '-');

export interface PricesResult {
  /** 還沒檢查過的回應（parse.ts 的 parsePrices）。 */
  body: unknown;
  bytes: number;
}

export interface TiingoClientOptions {
  fetch?: FetchLike | undefined;
  timeoutMs?: number;
}

export interface TiingoClient {
  /** 一檔從 startDate 起的日 K；失敗丟 TiingoError。signal 停下時丟它的原因。 */
  prices(key: string, symbol: string, startDate: string, signal: AbortSignal): Promise<PricesResult>;
}

async function readText(body: Response['body'], got: { bytes: number }): Promise<string> {
  const chunks: Uint8Array[] = [];
  // 提早離開迴圈就會關掉串流，後面的不再收
  for await (const chunk of body ?? []) {
    got.bytes += chunk.byteLength;
    if (got.bytes > MAX_BYTES) throw new TiingoError('format', got.bytes);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createTiingoClient(options: TiingoClientOptions = {}): TiingoClient {
  const doFetch: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  return {
    async prices(key, symbol, startDate, signal) {
      // 放不進標頭的字（貼到中文、換行）：不用問就知道不對
      if (!/^[\x21-\x7e]+$/.test(key)) throw new TiingoError('badKey');
      const url = `${HOST}/tiingo/daily/${encodeURIComponent(tickerOf(symbol))}/prices?startDate=${startDate}&format=json&resampleFreq=daily`;
      let status: number;
      let text = '';
      const got = { bytes: 0 };
      try {
        const res = await doFetch(url, {
          headers: { Authorization: `Token ${key}`, Accept: 'application/json', 'User-Agent': USER_AGENT },
          redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS)]),
        });
        status = res.status;
        if (status !== 200) await res.body?.cancel(); else text = await readText(res.body, got);
      } catch (error) {
        signal.throwIfAborted();
        // 原本的錯誤不往外傳（fetch 的錯誤可能帶著標頭的內容，例如金鑰裡有不能放進標頭的字）
        throw error instanceof TiingoError ? error : new TiingoError('network', got.bytes);
      }
      if (status === 401 || status === 403) throw new TiingoError('badKey');
      if (status === 404) throw new TiingoError('notFound');
      if (status === 429) throw new TiingoError('limited');
      if (status !== 200) throw new TiingoError('network');
      try { return { body: JSON.parse(text) as unknown, bytes: got.bytes }; } catch { throw new TiingoError('format', got.bytes); }
    },
  };
}
