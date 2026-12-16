// 大盤指數的商品代碼（D-011、docs/tasks/market-index.md）：頂端指數模組與 K 線的換股清單共用這一份，代號要改只改這裡。
// 代號用和行情來源無關的 IX 那一套（核心格式 1.1）；各家的代號由轉接器對照。模擬行情的那一檔排在最後（真的有時用真的）。
// 純資料與計算，不碰 DOM。
import type { InstrumentId } from '@istock/model';

export interface MarketIndex {
  /** 畫面上的短名字。 */
  readonly name: string;
  /** 依序找商品清單裡有、種類是 index 的第一個。 */
  readonly ids: readonly InstrumentId[];
}

/** 加權、櫃買（永豐的代號 IX0001、IX0043，大盤指數第 0 段查證；畫面上顯示的代號另外談）。 */
export const MARKET_INDICES: readonly MarketIndex[] = [
  { name: '加權', ids: ['TWSE:IX0001' as InstrumentId, 'SIM:IX0001' as InstrumentId] },
  { name: '櫃買', ids: ['TPEX:IX0043' as InstrumentId, 'SIM:IX0043' as InstrumentId] },
];

/** 這一個指數在這台裝置的商品清單裡是哪一檔；清單還沒拿到、或沒有這個指數是 undefined。 */
export function resolveIndex(index: MarketIndex, info: (id: InstrumentId) => { kind: string } | undefined): InstrumentId | undefined {
  return index.ids.find((id) => info(id)?.kind === 'index');
}
