// 大批資料的二進位（docs/plans/core-formats.md 6.4）：K 線歷史與全市場快照走 HTTPS 時用，按欄排。
//
// 排法（💡 草案，量過再改；位元組的例子見 packages/model/tests/binary.test.ts 的 1-3）：
//   0   4 個位元組的識別字 "ISTK"
//   4   檔頭的長度 H（uint32，小端序）
//   8   檔頭：H 個位元組的 UTF-8 JSON {"format":0,"type":…,"v":…,"rows":…,"common":{…},"columns":[{"name":…,"type":"f64"|"str"},…]}
//       一整批都一樣的欄位（type、v、source，K 線的 instrument、interval、final）放 common，不每列重複
//   接著補 0 到 8 的倍數，然後照 columns 的順序一欄接一欄：
//     f64：rows 個 Float64（小端序）；沒有值寫 NaN（固定是 0x7FF8000000000000）
//     str：rows 個 uint32 的位元組長度，接著所有字串的 UTF-8，再補 0 到 8 的倍數
// 每一欄都從 8 的倍數開始，所以解碼時 f64 欄直接是一條 Float64Array（不複製；輸入沒對齊時才複製）。
// 2 的 53 次方以內的整數放在 Float64 裡是精確的，價格、數量、時間點讀進來就是一般的數字。交易日寫成 yyyymmdd 的數字。
import type { Bar, Snapshot, TradingDay } from './types.ts';

export const BINARY_FORMAT = 0;
const MAGIC = [0x49, 0x53, 0x54, 0x4b];

export type Column =
  | { name: string; type: 'f64'; values: ArrayLike<number> }
  | { name: string; type: 'str'; values: readonly string[] };

export interface Table {
  type: string;
  v: number;
  common: Record<string, string | number | boolean>;
  columns: Column[];
}

export interface DecodedTable {
  type: string;
  v: number;
  rows: number;
  common: Record<string, string | number | boolean>;
  columns: Record<string, Float64Array | string[]>;
}

const pad8 = (n: number) => (8 - (n % 8)) % 8;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

export function encodeTable(table: Table): Uint8Array {
  const rows = table.columns[0]?.values.length ?? 0;
  const names = new Set<string>();
  for (const column of table.columns) {
    if (column.values.length !== rows) throw new Error(`每一欄的列數要一樣：${column.name}`);
    if (names.has(column.name)) throw new Error(`欄位重複：${column.name}`);
    names.add(column.name);
  }
  const header = encoder.encode(JSON.stringify({
    format: BINARY_FORMAT, type: table.type, v: table.v, rows, common: table.common,
    columns: table.columns.map((c) => ({ name: c.name, type: c.type })),
  }));
  const parts: Uint8Array[] = [];
  const head = new Uint8Array(8 + header.length + pad8(header.length));
  head.set(MAGIC, 0);
  new DataView(head.buffer).setUint32(4, header.length, true);
  head.set(header, 8);
  parts.push(head);
  for (const column of table.columns) {
    if (column.type === 'f64') {
      const bytes = new Uint8Array(rows * 8);
      const view = new DataView(bytes.buffer);
      for (let i = 0; i < rows; i++) {
        const value = column.values[i]!;
        if (Number.isNaN(value)) view.setUint32(i * 8 + 4, 0x7ff80000, true);
        else {
          if (!Number.isFinite(value)) throw new Error(`${column.name} 第 ${i} 列不是有限的數字`);
          view.setFloat64(i * 8, value, true);
        }
      }
      parts.push(bytes);
    } else {
      const encoded = column.values.map((s) => encoder.encode(s));
      const total = encoded.reduce((n, b) => n + b.length, 0);
      const bytes = new Uint8Array(rows * 4 + total + pad8(rows * 4 + total));
      const view = new DataView(bytes.buffer);
      let at = rows * 4;
      encoded.forEach((b, i) => { view.setUint32(i * 4, b.length, true); bytes.set(b, at); at += b.length; });
      parts.push(bytes);
    }
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

export function decodeTable(bytes: Uint8Array): DecodedTable {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fail = (why: string): never => { throw new Error(`二進位資料不對：${why}`); };
  if (bytes.length < 8 || MAGIC.some((b, i) => bytes[i] !== b)) fail('開頭不是 ISTK');
  const headerLength = view.getUint32(4, true);
  if (8 + headerLength > bytes.length) fail('檔頭超出長度');
  const header = JSON.parse(decoder.decode(bytes.subarray(8, 8 + headerLength))) as {
    format: number; type: string; v: number; rows: number; common: DecodedTable['common']; columns: { name: string; type: string }[];
  };
  if (header.format !== BINARY_FORMAT) fail(`不認得的格式版本 ${header.format}`);
  const { rows } = header;
  if (!Number.isSafeInteger(rows) || rows < 0) fail('列數不對');
  let at = 8 + headerLength + pad8(headerLength);
  const columns: DecodedTable['columns'] = {};
  for (const column of header.columns) {
    if (column.type === 'f64') {
      if (at + rows * 8 > bytes.length) fail(`${column.name} 超出長度`);
      const absolute = bytes.byteOffset + at;
      if (LITTLE_ENDIAN && absolute % 8 === 0) columns[column.name] = new Float64Array(bytes.buffer, absolute, rows);
      else {
        const values = new Float64Array(rows);
        for (let i = 0; i < rows; i++) values[i] = view.getFloat64(at + i * 8, true);
        columns[column.name] = values;
      }
      at += rows * 8;
    } else if (column.type === 'str') {
      if (at + rows * 4 > bytes.length) fail(`${column.name} 超出長度`);
      let text = at + rows * 4;
      const values: string[] = [];
      for (let i = 0; i < rows; i++) {
        const length = view.getUint32(at + i * 4, true);
        if (text + length > bytes.length) fail(`${column.name} 超出長度`);
        values.push(decoder.decode(bytes.subarray(text, text + length)));
        text += length;
      }
      columns[column.name] = values;
      at = text + pad8(text - at);
    } else fail(`不認得的欄位型別 ${column.type}`);
  }
  if (at !== bytes.length) fail('結尾有多的位元組');
  return { type: header.type, v: header.v, rows, common: header.common, columns };
}

const dayToNumber = (day: TradingDay) => Number(day.replaceAll('-', ''));
const numberToDay = (n: number): TradingDay => {
  const s = String(n);
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
};
const orNaN = (value: number | undefined) => value ?? NaN;

const BAR_COLUMNS = ['start', 'tradingDay', 'open', 'high', 'low', 'close', 'volume', 'turnover', 'ts'] as const;
const BAR_COMMON = ['source', 'instrument', 'interval', 'final', 'adjusted', 'session'] as const;

/** 同一檔、同一個週期的 K 棒編成二進位。common 的欄位（source、instrument、interval、final 等）每一根都要一樣。 */
export function encodeBars(bars: readonly Bar[]): Uint8Array {
  const first = bars[0];
  const common: Table['common'] = {};
  if (first) {
    for (const key of BAR_COMMON) {
      const value = first[key];
      if (bars.some((bar) => bar[key] !== value)) throw new Error(`同一批 K 棒的 ${key} 要一樣`);
      if (value !== undefined) common[key] = value;
    }
  }
  const columns: Column[] = BAR_COLUMNS.map((name) => ({
    name, type: 'f64' as const,
    values: bars.map((bar) => (name === 'tradingDay' ? dayToNumber(bar.tradingDay) : orNaN(bar[name]))),
  }));
  return encodeTable({ type: 'bar', v: 0, common, columns });
}

export function decodeBars(bytes: Uint8Array): Bar[] {
  const table = decodeTable(bytes);
  if (table.type !== 'bar') throw new Error(`不是 K 棒：${table.type}`);
  const col = (name: string) => table.columns[name] as Float64Array;
  const { source, instrument, interval, final, adjusted, session } = table.common;
  const bars: Bar[] = [];
  for (let i = 0; i < table.rows; i++) {
    const bar: Bar = {
      type: 'bar', v: 0, source: String(source), instrument: String(instrument), interval: String(interval),
      ts: col('ts')[i]!, start: col('start')[i]!, tradingDay: numberToDay(col('tradingDay')[i]!),
      open: col('open')[i]!, high: col('high')[i]!, low: col('low')[i]!, close: col('close')[i]!, volume: col('volume')[i]!,
      final: final === true,
    };
    const turnover = col('turnover')[i]!;
    if (!Number.isNaN(turnover)) bar.turnover = turnover;
    if (adjusted !== undefined) bar.adjusted = adjusted === true;
    if (session !== undefined) bar.session = session as Bar['session'] & string;
    bars.push(bar);
  }
  return bars;
}

const SNAPSHOT_NUMBERS = ['ts', 'tradingDay', 'referencePrice', 'last', 'open', 'high', 'low', 'volume', 'turnover', 'bidPrice', 'bidSize', 'askPrice', 'askSize', 'trialPrice'] as const;
/** 只有盤外時段的市場（美股）才有值的欄：整批都沒有就不放，台股的那一份一個位元組都不變。 */
const SNAPSHOT_EXTENDED = ['regularLast'] as const;
const SNAPSHOT_OPTIONAL = ['last', 'open', 'high', 'low', 'turnover', 'bidPrice', 'bidSize', 'askPrice', 'askSize', 'trialPrice', ...SNAPSHOT_EXTENDED] as const;

/** 全市場快照編成二進位：商品代碼是字串欄，其餘是數字欄；同一批的 source 要一樣。 */
export function encodeSnapshots(snapshots: readonly Snapshot[]): Uint8Array {
  const source = snapshots[0]?.source;
  if (snapshots.some((s) => s.source !== source)) throw new Error('同一批快照的 source 要一樣');
  const columns: Column[] = [
    { name: 'instrument', type: 'str', values: snapshots.map((s) => s.instrument) },
    ...[...SNAPSHOT_NUMBERS, ...SNAPSHOT_EXTENDED.filter((name) => snapshots.some((s) => s[name] !== undefined))].map((name) => ({
      name, type: 'f64' as const,
      values: snapshots.map((s) => (name === 'tradingDay' ? dayToNumber(s.tradingDay) : orNaN(s[name]))),
    })),
  ];
  return encodeTable({ type: 'snapshot', v: 0, common: source === undefined ? {} : { source }, columns });
}

export function decodeSnapshots(bytes: Uint8Array): Snapshot[] {
  const table = decodeTable(bytes);
  if (table.type !== 'snapshot') throw new Error(`不是快照：${table.type}`);
  const col = (name: string) => table.columns[name] as Float64Array;
  const instruments = table.columns.instrument as string[];
  const out: Snapshot[] = [];
  for (let i = 0; i < table.rows; i++) {
    const snapshot: Snapshot = {
      type: 'snapshot', v: 0, source: String(table.common.source), instrument: instruments[i]!, ts: col('ts')[i]!,
      tradingDay: numberToDay(col('tradingDay')[i]!), referencePrice: col('referencePrice')[i]!, volume: col('volume')[i]!,
    };
    for (const name of SNAPSHOT_OPTIONAL) {
      // 選填的欄可能整欄沒有（加欄位之前的伺服器編的，例如 trialPrice；草案 1.7）
      const value = (table.columns[name] as Float64Array | undefined)?.[i];
      if (value !== undefined && !Number.isNaN(value)) snapshot[name] = value;
    }
    out.push(snapshot);
  }
  return out;
}
