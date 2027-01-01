// 下市、下櫃的公司：官方的整份清單存在服務的資料庫，帳務認市場、公司行動認代號用（docs/tasks/twse-tpex-adapter.md 3.11）。
// 和每日的商品清單分開：不進核心的商品清單，所以搜尋、自選股、即時訂閱與清單的檔數都看不到它們。
import { DELISTED_TABLES, EXCHANGE_SOURCE, listedSpans } from '@istock/adapter-twse-tpex';
import type { Delisting, ListedSpan, SiteClient } from '@istock/adapter-twse-tpex';
import type { Instrument, InstrumentId } from '@istock/sdk';
import type { Storage } from '../storage/storage.ts';

const SETTING = 'exchange.delisted';

type Tables = { TWSE: Delisting[]; TPEX: Delisting[] };
/** 代號 → 在哪個市場待到哪一天。換新的一份時是新的物件。 */
export type DelistedList = ReadonlyMap<string, readonly ListedSpan[]>;
/** 兩個市場都拿到過才有，缺一邊的會認錯市場。 */
export interface DelistedStocks {
  list(): DelistedList | undefined;
  /** 讀上次存的；已經有了就不換。 */
  load(storage: Pick<Storage, 'getSetting'>): Promise<void>;
  /** 抓整份；回每一張的筆數，沒拿到的是原因。沒拿到的留著上一份。 */
  fetch(client: SiteClient, storage: Pick<Storage, 'getSetting' | 'setSetting'>): Promise<Record<string, number | string>>;
}

export function delistedStocks(): DelistedStocks {
  let tables: Partial<Tables> | undefined;
  let spans: DelistedList | undefined;
  const use = (next: Partial<Tables>) => {
    tables = next;
    spans = next.TWSE?.length && next.TPEX?.length ? listedSpans({ TWSE: next.TWSE, TPEX: next.TPEX }) : undefined;
  };
  const load: DelistedStocks['load'] = async (storage) => {
    let saved: Partial<Tables> = {};
    try { saved = JSON.parse((await storage.getSetting(SETTING)) ?? '{}') as Partial<Tables>; } catch { /* 當成還沒抓過 */ }
    if (!tables) use(saved);
  };
  return {
    list: () => spans,
    load,
    async fetch(client, storage) {
      await load(storage);
      const out: Record<string, number | string> = {};
      const next = { ...tables };
      await Promise.all(DELISTED_TABLES.map(async (table) => {
        try {
          const rows = table.parse(await client.request(table.site, table.request));
          // 清單只會越來越長：變短的當成沒拿完整，留著上一份。
          if (rows.length < (tables?.[table.venue]?.length ?? 0)) { out[table.venue] = 'short'; return; }
          next[table.venue] = rows;
          out[table.venue] = rows.length;
        } catch (error) { out[table.venue] = error instanceof Error ? error.name : 'unknown'; }
      }));
      const text = JSON.stringify(next);
      if (text !== JSON.stringify(tables)) { await storage.setSetting(SETTING, text); use(next); }
      return out;
    },
  };
}

/** 官方的表寫那一天在那個市場的這個代號，是不是後來下市的那一家。日期對不上的（那時已經下市，代號是別人的）不是。 */
export const delistedOn = (list: DelistedList | undefined, venue: string, code: string, day: string): boolean => list?.get(code)?.some((s) => s.venue === venue && s.until > day) ?? false;

/** 公司行動換成事件、日 K 換成價格時要的商品資料。 */
export const asInstrument = (venue: 'TWSE' | 'TPEX', code: string): Instrument => ({
  type: 'instrument', v: 0, source: EXCHANGE_SOURCE, ts: 0, instrument: `${venue}:${code}` as InstrumentId, symbol: code, venue, name: code, kind: 'stock', currency: 'TWD', priceDecimals: 2, lotSize: 1000, tickRule: 'TW',
});
