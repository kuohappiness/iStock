// 一次貼上一串代號（docs/tasks/watchlist-editing.md 第 1 段第 5 點）：空白、逗號、頓號、分號、換行分開都可以（例如從 Excel 複製一整欄）。
// 只在裝置上解析；加進去時伺服器照現有的 add 指令檢查每一檔（規格 3.2）。手機與電腦共用。
// 自選股面板的代號框與外殼的代號搜尋（指令列）共用這一份（自選股第 3 段收掉的技術債），所以放在 SDK。純計算，不碰 DOM。
import type { InstrumentId } from '@istock/model';

export interface PasteResult {
  /** 認得、還不在群組裡的（照貼上的順序，重複的只算一次）。 */
  fresh: InstrumentId[];
  /** 認得、已經在群組裡的。 */
  already: InstrumentId[];
  /** 不認得的代號（照原樣，重複的只列一次）。 */
  unknown: string[];
}

/** 把一串字拆成代號（去掉空的）。 */
export function splitCodes(text: string): string[] {
  return text.split(/[\s,，、;；]+/u).filter(Boolean);
}

/** 拆開、換成商品代碼、分成三種。resolve 是主程式的代號解析（WatchlistAccess.resolve）。 */
export function parseCodes(text: string, resolve: (code: string) => InstrumentId | undefined, existing: ReadonlySet<InstrumentId>): PasteResult {
  const out: PasteResult = { fresh: [], already: [], unknown: [] };
  const seen = new Set<string>();
  for (const code of splitCodes(text)) {
    const id = resolve(code);
    const key = id ?? `?${code.toUpperCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!id) out.unknown.push(code);
    else if (existing.has(id)) out.already.push(id);
    else out.fresh.push(id);
  }
  return out;
}

/** 解析的結果寫給人看：「認得 2 檔・不認得 9999・已經在群組裡 1 檔」。asking 是不認得的那幾個還在問伺服器。 */
export function pasteSummary(r: PasteResult, asking = false): string {
  const parts = [`認得 ${r.fresh.length} 檔`];
  if (r.unknown.length) parts.push(`${asking ? '正在找' : '不認得'} ${r.unknown.slice(0, 5).join('、')}${r.unknown.length > 5 ? ` 等 ${r.unknown.length} 個` : ''}`);
  if (r.already.length) parts.push(`已經在群組裡 ${r.already.length} 檔`);
  return parts.join('・');
}
