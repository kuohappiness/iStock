// 測試共用：電腦上原本的 Python 加上假的 finlab 套件（support/fake_finlab），跑真的 istock_finlab.py。
// 表是自編的小例子（價格、代號都是編的），不是真的行情。
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Instrument } from '@istock/sdk';
import { finlabPlatform, HELPER_SCRIPT } from '../../src/index.ts';

export const SCRIPT = fileURLToPath(HELPER_SCRIPT);
export const FAKE_PACKAGE = fileURLToPath(new URL('./fake_finlab', import.meta.url));

/** 電腦上原本的 Python 的完整路徑（子程序的 PATH 是我們自己列的，找不到 python3 這種短名字）。 */
export const SYSTEM_PYTHON: string = (() => {
  const name = process.platform === 'win32' ? 'python' : 'python3';
  const r = spawnSync(name, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' });
  const path = r.stdout?.trim();
  if (r.status !== 0 || !path) throw new Error(`測試要用電腦上的 ${name}，找不到`);
  return path;
})();

export function tempDir(t: { after(fn: () => void): void }, prefix = 'istock-finlab-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export interface RawTable { days: string[]; columns: string[]; values: Record<string, (number | null)[]> }
export interface FakeSpec {
  tables: Record<string, RawTable>;
  misbehave?: 'leak' | 'quota' | 'auth' | 'network' | 'hang' | 'crash';
  login?: { ok?: boolean; session?: Record<string, string> };
}

const EMPTY: RawTable = { days: [], columns: [], values: {} };
export const EVENT_TABLE_NAMES = [
  'dividend_tse:除權息前收盤價', 'dividend_tse:除權息參考價', 'dividend_otc:除權息前收盤價', 'dividend_otc:除權息參考價',
  'capital_reduction_tse:停止買賣前收盤價格', 'capital_reduction_tse:恢復買賣參考價',
  'capital_reduction_otc:最後交易之收盤價格', 'capital_reduction_otc:減資恢復買賣開始日參考價格',
];
export const PRICE_TABLE_NAMES = ['price:開盤價', 'price:最高價', 'price:最低價', 'price:收盤價', 'price:成交股數', 'price:成交金額'];

export const DAYS = ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05'];

/**
 * 自編的例子：
 * - 000011（上市）四天都有；11-03 開盤價缺（FinLab 那邊算 skipped），11-05 是「今天」（伺服器不收）。
 * - 000022（上櫃）11-02 沒成交（收盤價缺，不送）；11-04 的收盤價不在兩位小數上（offTick）。
 * - 000099 不在商品清單裡（unknownCodes）。
 * - 事件：000011 在 11-04 除息（前一天收盤 101.00、參考價 99.00）；000022 在 11-03 減資（50.00 → 60.00）；
 *   000099 一筆（不收）；000011 在 2026-10-01 除息、2026-09-15 減資（80.00 → 100.00）各一筆（遞增時從 since 以後才送）。
 * - 10-30 整個市場都沒有資料（休市那種），不送。
 * - 還原收盤價核對：000011 照 FinLab 的做法以最早那天為準往後調（最早那天 ÷ 原始 = 1、最後那天 = 101/99，兩者相除 = 99/101，和事件算的一樣）；000022 給錯的 0.5（核對失敗）。
 */
export function sampleSpec(over: Partial<FakeSpec> = {}): FakeSpec {
  const cols = ['000011', '000022', '000099'];
  // 第一天（10-30）整個市場都沒有資料（休市那種）：每一欄前面補一個空值。
  const t = (values: Record<string, (number | null)[]>): RawTable => ({
    days: ['2026-10-30', ...DAYS], columns: cols, values: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, [null, ...v]])),
  });
  const tables: Record<string, RawTable> = {
    'price:開盤價': t({ '000011': [100, null, 101, 99.5], '000022': [null, 50, 60, 61], '000099': [10, 10, 10, 10] }),
    'price:最高價': t({ '000011': [102, 103, 102, 100], '000022': [null, 51, 61, 62], '000099': [10, 10, 10, 10] }),
    'price:最低價': t({ '000011': [99, 100, 98, 99], '000022': [null, 49, 59, 60], '000099': [10, 10, 10, 10] }),
    'price:收盤價': t({ '000011': [101, 102, 99, 99.5], '000022': [null, 50.5, 60.123, 61], '000099': [10, 10, 10, 10] }),
    'price:成交股數': t({ '000011': [1000, 2000, 3000, 4000], '000022': [null, 500, 600, 700], '000099': [1, 1, 1, 1] }),
    'price:成交金額': t({ '000011': [101000, null, 297000, 398000], '000022': [null, 25250, 36074, 42700], '000099': [10, 10, 10, 10] }),
    'etl:adj_close': t({ '000011': [101, 102, 99 * 101 / 99, 99.5 * 101 / 99], '000022': [null, 25.25, 60.123, 61], '000099': [10, 10, 10, 10] }),
  };
  for (const name of EVENT_TABLE_NAMES) tables[name] = EMPTY;
  tables['dividend_tse:除權息前收盤價'] = { days: ['2026-10-01', '2026-11-04'], columns: ['000011 甲公司', '000099 不明'], values: { '000011 甲公司': [90, 101], '000099 不明': [null, 10] } };
  tables['dividend_tse:除權息參考價'] = { days: ['2026-10-01', '2026-11-04'], columns: ['000011 甲公司', '000099 不明'], values: { '000011 甲公司': [90, 99], '000099 不明': [null, 9] } };
  tables['capital_reduction_tse:停止買賣前收盤價格'] = { days: ['2026-09-15'], columns: ['000011 甲公司'], values: { '000011 甲公司': [80] } };
  tables['capital_reduction_tse:恢復買賣參考價'] = { days: ['2026-09-15'], columns: ['000011 甲公司'], values: { '000011 甲公司': [100] } };
  tables['capital_reduction_otc:最後交易之收盤價格'] = { days: ['2026-11-03'], columns: ['000022 乙公司'], values: { '000022 乙公司': [50] } };
  tables['capital_reduction_otc:減資恢復買賣開始日參考價格'] = { days: ['2026-11-03'], columns: ['000022 乙公司'], values: { '000022 乙公司': [60] } };
  return { tables, ...over };
}

export const instrument = (symbol: string, venue: 'TWSE' | 'TPEX', priceDecimals = 2): Instrument => ({
  type: 'instrument', v: 0, ts: 0, instrument: `${venue}:${symbol}`, symbol, venue, name: symbol, kind: 'stock', currency: 'TWD', priceDecimals, lotSize: 1000, tickRule: 'TW',
} as Instrument);

/** 寫好假套件要讀的表，回子程序要的環境變數（加在平台的基本環境變數上）。 */
export function fakeEnv(dir: string, spec: FakeSpec): { env: Record<string, string>; record: string; specPath: string } {
  const specPath = join(dir, 'fake-spec.json');
  const record = join(dir, 'fake-record.json');
  writeFileSync(specPath, JSON.stringify(spec));
  return { env: { PYTHONPATH: FAKE_PACKAGE, FAKE_FINLAB_SPEC: specPath, FAKE_FINLAB_RECORD: record, PYTHONDONTWRITEBYTECODE: '1' }, record, specPath };
}

export const readRecord = (path: string): Record<string, unknown> => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> : {});

export function helperEnv(home: string, extra: Record<string, string>): Record<string, string> {
  return { ...finlabPlatform().baseEnv(home), ...extra };
}
