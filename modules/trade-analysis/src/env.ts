// 每一張圖拿到的東西：現在的報表、比較的前一年、怎麼寫數字、去哪裡問別的。
import type { AnalysisAccess, AnalysisReport, InstrumentId, Rgba, Selection } from '@istock/sdk';
import type { Period, Words } from './core.ts';
import type { Store } from './store.ts';
import type { TermName } from './terms.ts';
import type { Tips } from './tip.ts';

/** 使用者在這一頁選過的；離開就忘了，不存。 */
export interface Picked {
  selection: Selection;
  period: Period | undefined;
  tab: string;
  /** 每一頁停在哪張圖。 */
  view: Record<string, string>;
  how: boolean;
  /** 沒算進去的那幾筆展開了沒。 */
  notes: boolean;
  monthly: 'money' | 'rate';
  /** 每月損益點了哪一格（YYYY-MM）。 */
  month: string | undefined;
  allContributions: boolean;
  trades: { filter: 'all' | 'win' | 'loss' | 'open'; sort: string; ascending: boolean; count: number; open: string | undefined };
  /** 長期持有的圖看哪一檔。 */
  long: InstrumentId | undefined;
  /** 正在存、存好了、存不進去：一次一件。 */
  saving: { key: string; text: string; failed: boolean } | undefined;
  /** 正在填實收的那一筆，與填到一半的字。 */
  receiving: { key: string; text: string } | undefined;
}
export interface Env {
  now: AnalysisReport;
  before: AnalysisReport | undefined;
  period: Period;
  periods: readonly Period[];
  picked: Picked;
  words: Words;
  name(id: string): string;
  store: Store;
  command: AnalysisAccess['command'];
  tips: Tips;
  /** 現在主題的顏色，格子上的字挑黑或白用。 */
  tones: { up: Rgba; down: Rgba; back: Rgba; inks: readonly [Rgba, Rgba] };
  /** 圖可以畫多寬（px）。 */
  width: number;
  render(): void;
}
/** 五格指標的一格。 */
export interface Fact { term: TermName; value: Node; note?: string | undefined }
export interface View { id: string; term: TermName; how?: () => (Node | string)[]; right?: (env: Env) => Node | undefined; draw(env: Env): (Node | undefined)[] }
export interface Tab { id: string; title: string; facts(env: Env): Fact[]; views: readonly View[] }
