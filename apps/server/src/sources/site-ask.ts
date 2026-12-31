// 送一個請求，等到有結果、逾時或要關機，先到的算：排在別人後面、網站不回，都不會一直等。
import { NetworkError } from '@istock/adapter-twse-tpex';
import type { Site, SiteClient, SiteRequest } from '@istock/adapter-twse-tpex';

/** 排在官方日 K 的請求後面時要等；這麼久還沒回就下次再試（毫秒）。 */
const TIMEOUT_MS = 3 * 60_000;

/** 💡 盤中不做大的事（台北 08:30～13:45，一天裡的微秒）。 */
export const MARKET_HOURS = [8.5 * 3_600_000_000, 13.75 * 3_600_000_000] as const;

export type Ask = (site: Site, request: Omit<SiteRequest, 'signal'>) => Promise<unknown>;
export function createAsk(client: SiteClient, stop: AbortSignal, timeoutMs = TIMEOUT_MS): Ask {
  return async (site, request) => {
    const timeout = new AbortController();
    const late = setTimeout(() => timeout.abort(new NetworkError('等太久')), timeoutMs);
    const signal = AbortSignal.any([stop, timeout.signal]);
    try {
      return await Promise.race([
        client.request(site, { ...request, signal }),
        new Promise<never>((_, reject) => { if (signal.aborted) reject(signal.reason); else signal.addEventListener('abort', () => reject(signal.reason), { once: true }); }),
      ]);
    } finally { clearTimeout(late); }
  };
}
