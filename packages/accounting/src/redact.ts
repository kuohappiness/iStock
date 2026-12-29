// 存之前把真的帳號、身分證字號、姓名換成代稱（規格 3.2〈換掉帳號〉）。
// - 只換文字：數字欄位不換，剛好和帳號一樣的金額不會被改掉。
// - 換完再掃一次，這次不管大小寫、全形半形與中間的空白、橫線：還看得到就整次不存，由呼叫的人記下原因。
// - 沒列在名單裡、但長得像身分證字號的，也整次不存。
export interface Identity {
  /** 真的帳號、身分證字號或姓名。 */
  real: string;
  /** 換成什麼。 */
  alias: string;
}

const loose = (text: string): string => text.normalize('NFKC').toUpperCase().replace(/[\s\p{Pd}_.·・]/gu, '');
/** 身分證字號與居留證號：一個字母、一個 1、2、8、9 或 A～D，再八個數字。 */
const NATIONAL_ID = /(?<![A-Z0-9])[A-Z][1289A-D]\d{8}(?!\d)/;
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 名單寫錯就丟出錯誤（訊息不帶內容）：太短的會把不相干的字也換掉。 */
function checkIdentities(identities: readonly Identity[]): void {
  if (identities.length === 0) throw new TypeError('沒有給要換掉的帳號：不知道要換什麼就不能存');
  for (const { real, alias } of identities) {
    const text = loose(real);
    if (text.length < (/^\d+$/.test(text) ? 5 : /^[\x20-\x7e]*$/.test(text) ? 3 : 2)) throw new TypeError('要換掉的帳號或姓名太短');
    if (identities.some((other) => loose(alias).includes(loose(other.real)))) throw new TypeError('代稱裡不能有真的帳號或姓名');
  }
}

/** 這段文字裡還看得到真的帳號、姓名，或像身分證字號的字。 */
export function reveals(text: string, identities: readonly Identity[]): boolean {
  const plain = loose(text);
  return identities.some(({ real }) => plain.includes(loose(real))) || NATIONAL_ID.test(text.normalize('NFKC').toUpperCase()) || NATIONAL_ID.test(plain);
}

/** 用 JSON.rawJSON 包起來的數字：印回去是券商原本寫的那幾個字。TypeScript 的型別還沒有這兩個函式。 */
const raw = JSON as typeof JSON & { rawJSON(text: string): Json; isRawJSON(value: unknown): boolean };

/**
 * 把券商回應的原文讀進來，數字照原文的寫法留著：一般的 JSON.parse 會把 1000.0 變成 1000、把超過 2^53 的整數改掉，存了就救不回來。
 * 收集的程式用這個讀回應，再交給 recordFetch。
 */
export function parseExact(text: string): Json {
  try {
    return JSON.parse(text, (_key, value: Json, context?: { source?: string }) => (typeof value === 'number' && context?.source !== undefined && String(value) !== context.source ? raw.rawJSON(context.source) : value)) as Json;
  } catch {
    // 原本的錯誤會帶出錯的地方前後的原文，可能就是帳號或姓名：不往外傳。
    throw new TypeError('券商的回應不是讀得懂的 JSON');
  }
}

export type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

/** 換好的一筆一筆；換不乾淨是 undefined。 */
export function redactRows(rows: readonly Json[], identities: readonly Identity[]): Json[] | undefined {
  checkIdentities(identities);
  // 長的先換：帳號包含分公司代碼時，不會只換掉一半。
  const byLength = [...identities].sort((a, b) => b.real.length - a.real.length);
  const pattern = new RegExp(byLength.map(({ real }) => escape(real)).join('|'), 'gi');
  const aliasOf = new Map(byLength.map(({ real, alias }) => [real.toUpperCase(), alias]));
  let clean = true;
  const replace = (text: string): string => {
    const out = text.replace(pattern, (found) => aliasOf.get(found.toUpperCase()) ?? '');
    if (reveals(out, identities)) clean = false;
    return out;
  };
  const walk = (value: Json): Json => {
    if (typeof value === 'string') return replace(value);
    if (raw.isRawJSON(value)) return value;
    if (Array.isArray(value)) return value.map(walk);
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(Object.entries(value).map(([key, inner]) => {
        // 欄位的名稱不改：名稱裡就有帳號的（沒見過的回應）整次不存。
        if (reveals(key, identities)) clean = false;
        return [key, walk(inner)];
      }));
    }
    // 讀進來就已經不準的大整數，存了也是錯的。
    if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('回應裡有不是數字的數字');
    if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) throw new TypeError('回應裡有大到讀不準的整數：要用 parseExact 讀');
    return value;
  };
  const out = rows.map(walk);
  return clean ? out : undefined;
}
