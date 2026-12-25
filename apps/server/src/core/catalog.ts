// 清單留在伺服器的市場（說明書的 listing 是 search；美股一萬兩千多檔，docs/tasks/us-stocks.md 第 1 段第 6 點）：整個市場只有代號與交易所的
// 那一份。裝置搜尋時才問（GET /api/search），名稱、昨收等有人要那一檔時才查（market-day.ts 的 lookUp）。
// - 存在 market.sqlite 的 meta（重開馬上能搜），每個交易日向來源問一次；問不到就用手上的，💡 5 分鐘後再問，每次加倍到 30 分鐘。
// - 還沒查過商品資料的先給一份暫時的：名稱就是代號，種類當成股票（有這種清單的市場，各種類的規則要一樣）。
import { isValidInstrument, marketOf, provisionalInfo } from '@istock/model';
import type { Instrument, InstrumentId, InstrumentInfo, Micros, TradingDay, Venue } from '@istock/model';
import type { CatalogEntry } from '@istock/sdk';
import type { Storage } from '../storage/storage.ts';
import type { Logger } from './log.ts';
import type { QueryOutcome } from './scheduler.ts';

/** 問不到或回空：隔 5 分鐘再問，每次加倍、最多 30 分鐘。每一次都算一整份清單的流量，不能吃掉台股一天的。 */
const RETRY_MICROS = 5 * 60_000_000;
const RETRY_MAX_MICROS = 30 * 60_000_000;
/** 💡 一次搜尋最多回幾檔（和裝置上的搜尋一樣）、打的字最長幾個字。 */
export const CATALOG_SEARCH_LIMIT = 20;
export const CATALOG_QUERY_MAX = 40;
/** 💡 一次最多問幾個代號（裝置貼一串代號時分批問）。 */
export const CATALOG_CODES_MAX = 100;

/** 送給裝置的一檔商品資料。 */
export const instrumentInfo = (i: Instrument): InstrumentInfo => ({ instrument: i.instrument, symbol: i.symbol, name: i.name, kind: i.kind, priceDecimals: i.priceDecimals, tickRule: i.tickRule });

export interface CatalogOptions {
  venue: Venue;
  storage: Pick<Storage, 'getMarketMeta' | 'setMarketMeta'>;
  query(venue: Venue): Promise<QueryOutcome<CatalogEntry[]>>;
  systemNow: () => Micros;
  log?: Logger | undefined;
}

export type Catalog = ReturnType<typeof createCatalog>;

export function createCatalog({ venue, storage, query, systemNow, log }: CatalogOptions) {
  const { rules } = marketOf(venue);
  const metaKey = `catalog|${venue}`;
  /** 代號（照短的在前、再照字母）→ 交易所。 */
  let entries: ReadonlyMap<string, string> = new Map();
  /** 手上的是哪一個交易日問到的。 */
  let day: TradingDay | undefined;
  let nextAt = -Infinity;
  let retry = RETRY_MICROS;
  let running: Promise<void> | undefined;

  const use = (list: readonly CatalogEntry[]) => {
    const valid = list.filter((e) => isValidInstrument(`${venue}:${e.symbol}`));
    if (valid.length < list.length) log?.info('core.catalog-skipped', { venue, count: list.length - valid.length });
    entries = new Map(valid.sort((a, b) => a.symbol.length - b.symbol.length || (a.symbol < b.symbol ? -1 : 1)).map((e) => [e.symbol, e.exchange]));
  };
  const symbolOf = (id: InstrumentId) => id.slice(id.indexOf(':') + 1);

  return {
    get size() { return entries.size; },
    /** 重開：先用存著的。 */
    async load() {
      const text = await storage.getMarketMeta(metaKey);
      if (text === undefined) return;
      const saved = JSON.parse(text) as { day: TradingDay; entries: [string, string][] };
      day = saved.day;
      use(saved.entries.map(([symbol, exchange]) => ({ symbol, exchange })));
      log?.info('core.catalog-cached', { venue, instruments: entries.size });
    },
    /** 這個交易日還沒問過就問一次。 */
    refresh(today: TradingDay): Promise<void> | undefined {
      if (day === today || systemNow() < nextAt) return undefined;
      nextAt = systemNow() + retry;
      retry = Math.min(retry * 2, RETRY_MAX_MICROS);
      running = (async () => {
        const outcome = await query(venue);
        // 回空的不換掉手上的
        if (!outcome.ok || !outcome.value.length) {
          log?.warn('core.catalog-failed', { venue, reason: outcome.ok ? 'empty' : outcome.reason, kept: entries.size });
          return;
        }
        use(outcome.value);
        day = today;
        retry = RETRY_MICROS;
        nextAt = -Infinity;
        log?.info('core.catalog-loaded', { venue, instruments: entries.size });
        await storage.setMarketMeta(metaKey, JSON.stringify({ day, entries: [...entries] }));
      })().catch((error: unknown) => { log?.error('core.catalog-failed', error, { venue }); }).finally(() => { running = undefined; });
      return running;
    },
    idle: () => running,
    exchange: (id: InstrumentId) => entries.get(symbolOf(id)),
    /** 清單裡有這一檔：暫時的商品資料。 */
    provisional(id: InstrumentId): Instrument | undefined {
      const info = entries.has(symbolOf(id)) ? provisionalInfo(id) : undefined;
      return info && { type: 'instrument', v: 0, source: 'core', ts: 0, ...info, kind: 'stock', venue, currency: rules.currency, lotSize: rules.kinds.stock!.lotSize };
    },
    /** 這幾個代號在清單裡的那幾檔（完全一樣的才算；全形、大小寫不分，重複的只回一次），照問的順序。 */
    find(codes: readonly string[]): InstrumentId[] {
      return [...new Set(codes.map((code) => code.normalize('NFKC').toUpperCase().trim()))].filter((code) => entries.has(code)).map((code): InstrumentId => `${venue}:${code}`);
    },
    /**
     * 照打的字找：代號開頭 > 名稱開頭 > 名稱包含（名稱只有查過商品資料的 known 有）；同一級短的在前（代號一樣的就是第一個），再照字母。
     * 全形轉半形、大小寫不分，和裝置上的搜尋（apps/web/src/search.ts）同一個順序。
     */
    search(text: string, known: ReadonlyMap<InstrumentId, Instrument>, limit = CATALOG_SEARCH_LIMIT): InstrumentId[] {
      const q = text.normalize('NFKC').toUpperCase().trim();
      if (!q) return [];
      const tiers: InstrumentId[][] = [[], [], []];
      for (const symbol of entries.keys()) {
        const id: InstrumentId = `${venue}:${symbol}`;
        const name = known.get(id)?.name.normalize('NFKC').toUpperCase();
        const tier = symbol.startsWith(q) ? 0 : name?.startsWith(q) ? 1 : name?.includes(q) ? 2 : -1;
        if (tier >= 0) tiers[tier]!.push(id);
      }
      return tiers.flat().slice(0, limit);
    },
  };
}
