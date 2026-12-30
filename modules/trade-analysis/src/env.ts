// 每一張圖拿到的東西：現在的報表、比較的前一年、怎麼寫數字、去哪裡問別的。
import type { AnalysisAccess, AnalysisQueryReject, AnalysisReport, InstrumentId, Rgba, Selection } from '@istock/sdk';
import type { Period, Words } from './core.ts';
import type { Shape } from './shape.ts';
import type { Store } from './store.ts';
import type { TermName } from './terms.ts';
import type { Tips } from './tip.ts';
import type { FeeForm } from './views/fees.ts';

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
  /** 手機的每月損益一次放四年：往前翻了幾次。 */
  yearsBack: number;
  allContributions: boolean;
  trades: { filter: 'all' | 'win' | 'loss' | 'open'; sort: string; ascending: boolean; count: number; open: string | undefined };
  /** 加減碼看哪一段（帳戶、代號、進場日；不看 id，重算過 id 會換）。 */
  episode: string | undefined;
  /** 停損試算停在幾 %。 */
  stop: number;
  /** 持股時間軸列出全部的檔。 */
  allRows: boolean;
  /** 正在看手續費折扣；form 是填到一半的那一份。 */
  fees: { form?: FeeForm } | undefined;
  /** 長期持有的圖看哪一檔。 */
  long: InstrumentId | undefined;
  /** 正在存、存不進去：一次一件；正在存的那一件要等到回答，換到別處也不清掉。 */
  saving: { key: string; text: string; failed: boolean } | undefined;
  /** 正在填實收的那一筆，與填到一半的字。 */
  receiving: { key: string; text: string } | undefined;
}
export interface Env {
  now: AnalysisReport;
  /** 伺服器現在的就是這一份；換了新的、還沒拿到時是 false，段的 id 這時不能拿去問（3.10）。 */
  fresh: boolean;
  before: AnalysisReport | undefined;
  /** 前一年的那一份還沒拿到：正在拿，或沒查成的原因；拿到了、本來就沒有前一年的是 undefined。 */
  beforeMissing: { error?: AnalysisQueryReject } | undefined;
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
  shape: Shape;
  /** 圖畫多高：手機矮一點，一個螢幕才看得完一張。 */
  tall(height: number): number;
  render(): void;
  /** 交易明細打開哪一段；手機是換成整頁。 */
  openTrade(key: string | undefined): void;
}
/** 五格指標的一格。 */
export interface Fact { term: TermName; value: Node; note?: string | undefined }
export interface View { id: string; term: TermName; how?: (env: Env) => (Node | string)[]; right?: (env: Env) => Node | undefined; draw(env: Env): (Node | undefined)[] }
export interface Tab { id: string; title: string; facts(env: Env): Fact[]; views: readonly View[] }
