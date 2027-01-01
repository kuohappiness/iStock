// 帳務收集的狀態印出來的樣子（istock-admin accounting-status 等）。只印代稱、日期、個數、原因與欄位名稱：不印代號、金額、股數；
// 帳號的最後兩碼只有 accounting-confirm 印。
import type { Summary } from '@istock/accounting';
import type { ExportStatus, ImportStatus } from './transfer.ts';
import type { AccountStatus, CollectStatus, ConfirmStatus } from './collector.ts';
import { OPEN_FAILURES } from './report.ts';
import { BACKFILL_YEARS } from './schedule.ts';
import type { DueKind } from './schedule.ts';
import { KIND_NAMES } from './shape.ts';
import type { AccountType } from './shape.ts';
import { LONG_MS } from './pauses.ts';
import type { Pauses, Step } from './pauses.ts';

/** 從備份放回去的步驟。 */
const FROM_BACKUP = '先確認備份打得開（accounting-check），再 accounting-delete、匯入備份、重新確認帳戶';
/** 帳務的檔打不開的原因。都是停下來、檔不動，行情照常。 */
export const DB_ERRORS: Readonly<Record<string, string>> = {
  fileKeyMissing: `帳務檔是加密的，保管處裡卻沒有它的鑰匙。先停著、不動檔、也不產生新的鑰匙：把保管處放回去就會接著收集。真的救不回來才從備份放回去：${FROM_BACKUP}`,
  fileKeyInvalid: `保管處裡帳務檔的鑰匙看不懂。先停著、不動檔。保管處救不回來才從備份放回去：${FROM_BACKUP}`,
  fileKeyUnsaved: '帳務檔的鑰匙存不進保管處，所以沒有建帳務檔',
  wrongKey: `保管處裡的不是這個帳務檔的鑰匙（多半是保管處或帳務檔有一個是別台的、或換回舊的）。先停著、不動檔。換不回對的才從備份放回去：${FROM_BACKUP}`, // leak-ok: 錯誤的說明，不是金鑰
  damaged: `帳務檔壞了，前一晚的那一份也不能用。先停著、不動檔。要從備份放回去：${FROM_BACKUP}`,
  tooNew: '帳務檔是比較新的版本寫的：更新伺服器之後才打得開。先停著、不動檔。已經是最新版還這樣，就是檔頭壞了，照檔壞了的方式從備份放回去',
  plain: '主機上的帳務檔沒有加密，不收：要從電腦用搬進來的步驟',
};
const TYPE_NAMES: Readonly<Record<AccountType, string>> = { S: '證券', F: '期貨', H: '複委託' };
const DUE_NAMES: Readonly<Record<DueKind, string>> = { balance: '餘額', settlements: '交割款', margin: '保證金', positions: '庫存', realized: '已實現' };
/** 原因的代碼 → 看得懂的話；http-406 這類照代碼印。 */
const REASONS: Readonly<Record<string, string>> = {
  ...OPEN_FAILURES, ok: '成功', some: '有的沒查到', cancelled: '中途停下來（伺服器停了或開關關掉）', limited: '券商說查太快了，今天不再查', ended: 'shioaji 自己結束了', timeout: '券商太久沒回應',
  otherAccounts: '登入後看到的帳戶都不認得', noAccounts: '登入後沒有看到帳戶', accounts: '帳戶清單查不到', vault: '帳戶的對照存不進保管處', identity: '回應裡的帳號換不乾淨，沒有存', db: '帳務資料庫打不開或寫不進去',
  notRun: '沒有查（伺服器沒開，或開關關著）', suspicious: '可疑，沒有採用', lots_missing: '有的明細沒查到', details: '有的明細沒查到', tooLate: '太晚查到，已經不是那一天的', errmsg: '券商回錯誤訊息', shape: '回應的格式看不懂', format: '回應的格式看不懂',
  marketDropped: '看盤那邊斷線，先停下來登出', refresh: '中途按了「更新」，券商沒回或太快，先停下來，晚一點再補', notListed: '登入後沒看到這個帳戶', connections: '券商那邊的連線一直很滿，先讓給看盤', market: '等看盤那邊接好', probe: 'accounting-probe 一直在跑', marketLimited: '看盤那邊被券商限流，兩邊都停',
  later: '今晚的時間到了，下一個晚上接著補', done: '補完了', prices: '價格寫法不一樣，停著',
};
export const reasonText = (reason: string): string => (Object.hasOwn(REASONS, reason) ? REASONS[reason]! : /^http-\d{3}$/.test(reason) ? `券商回 HTTP ${reason.slice(5)}` : '其他錯誤');
const CHECKS: Readonly<Record<string, string>> = { close_cost: '平倉稅費', realized: '已實現', realized_lots: '平倉的明細', positions: '庫存', position_lots: '庫存的明細', quantity: '股數', open_lots: '買進的批' };
const CHECK_REASONS: Readonly<Record<string, string>> = {
  missing: '還沒查到', paid_differs: '各批的付出成本加起來和均價對不上', other_item: '明細是別種東西', quantity: '股數加起來不對', open_day: '買進日比較晚', negative: '倒推出負的', ex_dividend: '有除權息', too_big: '倒推出來太大', fee_missing: '明細沒寫費用', direction_unknown: '可能先賣後買', lot_changed: '不見了、對不到平倉', realized_missing: '那幾天的已實現沒查到', unknown: '',
};
const KIND = { cash: '現股', margin: '融資', short: '融券', sbl_short: '借券賣出' } as const;
/** 對不上的是哪一種情況（packages/accounting 的 clues.ts）。 */
const CLUES: Readonly<Record<string, string>> = {
  ...Object.fromEntries(Object.entries(KIND).flatMap(([a, from]) => [[`kind_${a}`, from], ...Object.entries(KIND).map(([b, to]) => [`as_${a}_${b}`, `清單寫${from}、明細寫${to}`])])),
  ...Object.fromEntries(Object.entries(KIND).flatMap(([a, from]) => Object.entries(KIND).flatMap(([b, to]) => [[`from_${a}_${b}`, `清單寫${from}、明細寫${to}，明細寫著還了融資金額`], [`offset_${a}_${b}`, `清單寫${from}、明細寫${to}，融資買、融券賣的當沖`], [`follows_${a}_${b}`, `清單寫${from}、明細寫${to}，價差小、跟著別的當沖算`]]))),
  offset: '融資買、融券賣的當沖', repays_zero: '償還的都寫 0', repays_blank: '償還的沒寫', dividend_zero: '寫 0', dividend_blank: '沒寫', dividend_given: '有金額',
  ...Object.fromEntries(Array.from({ length: 11 }, (_, n) => [`cost_thousandths_${n}`, `倒推的稅費約是成交額的千分之 ${n}${n === 10 ? ' 以上' : ''}`])),
  day_trade: '當沖', part_day_trade: '一部分當沖', free_lot: '有 0 元的批', dividend: '有除權息金額', dividend_negative: '除權息金額是負的', interest: '有利息',
  size_tiny: '差 5 元以內', size_fee: '差成交額 0.5% 以內', size_some: '差成交額 0.5%～5%', size_big: '差成交額 5% 以上',
  fits_as_is: '照現在的算法就合理', fits_dividend_added: '加上除權息就合理', fits_dividend_removed: '減掉除權息就合理', fits_without_interest: '不扣利息就合理', fits_without_fees: '不扣明細的費用就合理',
  fits_lot_cost: '改用明細的成本就合理', fits_lot_cost_without_fees: '改用明細的成本、不扣費用就合理', fits_interest_income: '利息當成收入就合理', fits_reversed: '當成先賣後買就合理', fits_none: '哪一種算法都不合理',
  paid_more: '成本比較多', paid_less: '成本比較少', paid_fits_fee: '差的剛好是手續費', paid_fits_unit_price: '寫的像是一股的價格', paid_fits_none: '換別種讀法也對不上', paid_fee_missing: '手續費沒寫或扣不掉', paid_fits_dividend: '差的剛好是除息金額', paid_off_tick: '單價大多不像成交價', paid_fits_loan: '加上融資金額就對得上', paid_fits_written: '不加融資金額就對得上', paid_loan_empty: '沒寫或看不懂融資金額', paid_loan_near: '加上融資金額差不到 1%', paid_list_loan_near: '加上庫存那一列的融資金額差不到 1%',
  rule_loan: '要加上融資金額才對得上均價', rule_fee_in_paid: '成本含手續費、均價不含', rule_fee_in_average: '均價含手續費、成本不含', rule_fee_in_both: '成本與均價都含手續費', rule_fee_in_none: '成本與均價都不含手續費', rule_dividend: '均價扣掉了除息金額',
  rule_by_average: '手續費是和均價比出來的', rule_by_tick: '手續費是看升降單位知道的', rule_by_sale: '手續費是看平倉的單價知道的', rule_by_example: '手續費含不含看不出來、照官方的例子', rule_unsure: '都不像成交價、不採用',
  ...Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`paid_tenths_${n}`, `成本約是均價算出來的 ${n} 成`])),
  price_empty: '明細沒寫價格', price_negative: '明細的價格是負的', cost_given: '有寫成本', cost_empty: '沒寫成本', cost_not_positive: '成本是 0 或負的',
  ...Object.fromEntries(Object.entries({ negative: '照負的單價算', positive: '去掉負號', zero: '當成 0 元', cost: '改用明細的成本' }).flatMap(([way, text]) => [[`price_fits_${way}`, `${text}就合理`], [`price_fits_${way}_dividend`, `${text}、再加回除權息就合理`]])),
  other_symbol: '代號不同', all_lots: '整份都是', some_lots: '只有幾批是', quantity_same: '股數一樣', quantity_differs: '股數也不同', fits_other_row: '剛好是清單的另一筆', fits_as_listed: '照清單的種類算也說得通', fits_both_ways: '照清單或明細的種類算都說得通', listed_negative: '照清單的種類倒推是負的', listed_too_big: '照清單的種類倒推太大', listed_fee_missing: '明細沒寫費用', listed_ex_dividend: '有除權息', fits_as_detail: '照明細的種類算才說得通', detail_negative: '照明細的種類倒推是負的', detail_too_big: '照明細的種類倒推太大', detail_fee_missing: '照明細的種類缺費用', detail_ex_dividend: '照明細的種類有除權息', detail_too_small: '照明細的種類倒推太小', listed_too_small: '照清單的種類倒推太小', repays_loan: '有還融資金額', repays_margin: '有還保證金或擔保品', repays_unclear: '保證金或擔保品沒寫清楚', held_as_listed: '平倉前的庫存是清單寫的那一種', open_tax: '建立時有繳稅', asked_once: '只查過一次、會再查', asked_again: '查過兩次以上',
  moved_price_near: '變成價格很接近的一批', moved_price_far: '變成同一天別的價格', moved_kind: '變成別的種類', moved_matched: '平倉像是配到庫存裡的另一批', moved_day: '變成別的買進日', moved_later: '之後買的有一批股數一樣', moved_none: '找不到像的一批', moved_unsure: '前後兩次庫存有明細沒查到、分不出來', same_kind: '種類一樣', other_kind: '種類不同',
  old_on_tick: '原本的價格在升降單位上', old_off_tick: '原本的價格不在升降單位上', new_on_tick: '變成的價格在升降單位上', new_off_tick: '變成的價格不在升降單位上',
  moved_held: '像的那批還在庫存', moved_closed: '像的那批平倉了', moved_both: '像的那批平倉一部分、還有庫存', sale_none: '那段時間同一檔沒有平倉', sale_that_day: '前一次庫存那天就有平倉、可能重複算', sale_known: '那段時間同一檔有平倉', sale_unclear: '那段時間同一檔有平倉、明細沒齊',
  symbol_stock: '像一般股票', symbol_etf: '像 ETF', symbol_warrant: '像權證', symbol_bond: '像可轉債', symbol_other: '其他代號', closed_this_year: '最後賣在今年', closed_5_years: '最後賣在 5 年內', closed_older: '更早以前賣的', never_closed: '還沒賣過',
};
const clueText = (clue: string): string => (Object.hasOwn(CLUES, clue) ? CLUES[clue]! : '其他');
/** 每一種情況各幾件，分開數：同一件會數在好幾種裡。 */
const cluesOf = (a: AccountStatus, what: string, reason: string): string => {
  const list = a.clues.filter((c) => c.what === what && c.reason === reason).map((c) => ({ text: clueText(c.clue), count: c.count }));
  return list.length ? `：${list.map((c) => `${c.text} ${c.count}`).join('、')}` : '';
};
const STEPS: Readonly<Record<Step, string>> = { prepare: '準備', verify: '核對程式', spawn: '開程式', login: '登入', query: '查詢', close: '關掉' };
/** 以前存的只分啟動、查詢、關掉。 */
const stepName = (step: string): string => (Object.hasOwn(STEPS, step) ? STEPS[step as Step] : '啟動');
const pausesText = ({ max, at, long }: Pauses): string => {
  const steps = Object.entries(long).map(([step, n]) => `${stepName(step)}時 ${n} 次`);
  return `伺服器最久停頓 ${max} 毫秒${at ? `（${stepName(at)}時）` : ''}；超過 ${LONG_MS} 毫秒的：${steps.length ? steps.join('、') : '沒有'}`;
};
const taipei = (ms: number) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 16).replace('T', ' ');
const name = (alias: string, type: AccountType) => `${alias}（${TYPE_NAMES[type]}）`;

function accountLines(a: AccountStatus): string[] {
  const out = [`${name(a.alias, a.type)}｜最後查到 ${a.lastAt === undefined ? '—' : taipei(a.lastAt / 1000)}`];
  out.push(`  存了幾天：${a.kinds.map((k) => `${DUE_NAMES[k.kind]} ${k.days} 天${k.last ? `（到 ${k.last}）` : ''}`).join('、')}`);
  if (a.missingDays) {
    out.push(`  缺 ${a.missingDays} 天：`);
    for (const m of a.missing) out.push(`    ${m.day}：${m.kinds.map((k) => `${DUE_NAMES[k.kind]}（${reasonText(k.reason)}）`).join('、')}`);
    if (a.missingDays > a.missing.length) out.push('    更早的不列');
  } else if (a.type !== 'H') out.push('  沒有缺的日子');
  if (a.failing.length) out.push(`  上一次沒查到：${a.failing.map((f) => `${DUE_NAMES[f.kind] ?? '股利'}（${reasonText(f.reason)}）`).join('、')}`);
  const r = a.realized;
  const year = r?.from.slice(0, 4);
  if (r) out.push(`  已實現：${r.from} 到 ${r.through} 都查過${r.gap ? '，後面還有沒查的' : ''}｜往回補：${{ done: `補完了（往前 ${BACKFILL_YEARS} 年，到 ${year} 年）`, limit: `券商不給更早的了（到 ${year} 年）`, stuck: `查不到更早的（${reasonText(a.stuckBy ?? '')}；到 ${year} 年），之後的晚上順便再試`, more: '還沒補完', none: '還沒開始' }[a.backfill]}${a.firstCloseYear ? `｜查得到的最早平倉在 ${a.firstCloseYear} 年` : ''}`);
  else out.push('  已實現：還沒查到過');
  if (a.unreadable) out.push(`  看不懂、沒有採用的：${a.unreadable} 件（原文有存，程式修好之後重算）`);
  if (a.suspicious) out.push(`  可疑、等著再查一次：${a.suspicious} 件`);
  if (a.missingLots) out.push(`  平倉的明細沒查齊的：${a.missingLots} 個月`);
  if (a.unknownVenue) out.push(`  找不到市場的：${a.unknownVenue} 檔${cluesOf(a, 'venue', 'unknown')}`);
  const rules = Map.groupBy(a.clues.filter((c) => c.what === 'paid_rule'), (c) => c.reason);
  if (rules.size) out.push('  還沒賣的批，付出成本的讀法：');
  for (const [kind, list] of rules) {
    const countOf = (clue: string) => list.find((c) => c.clue === clue)?.count ?? 0;
    out.push(`    ${Object.hasOwn(KIND, kind) ? KIND[kind as keyof typeof KIND] : '其他'}：${list.filter((c) => c.clue !== 'rule_seen' && c.clue !== 'rule_matched').map((c) => clueText(c.clue)).join('、')}；${countOf('rule_seen')} 份不同的明細，${countOf('rule_matched')} 份和均價對得上`);
  }
  for (const c of a.clues) if (c.what === 'kind_from_detail') out.push(`  種類照明細算的平倉（${clueText(c.clue)}）：${c.count} 件`);
  const dividends = a.clues.filter((c) => c.what === 'margin_dividend');
  if (dividends.length) out.push(`  平倉的融資，明細的除權息：${dividends.map((c) => `${clueText(c.clue)} ${c.count} 批`).join('、')}`);
  const checks = a.checks.reduce((n, c) => n + c.count, 0);
  if (checks) out.push(`  對不上、要看的 ${checks} 件（後面是每一種情況各幾件，分開數的）：`);
  for (const c of a.checks) out.push(`    ${CHECKS[c.what] ?? c.what}（${(Object.hasOwn(CHECK_REASONS, c.reason) ? CHECK_REASONS[c.reason] : '') || (/^unreadable_[a-z_]+$/.test(c.reason) ? `看不懂 ${c.reason.slice(11)}` : '') || (/^[a-z_]+$/.test(c.reason) ? c.reason : '其他')}）${c.count}${cluesOf(a, c.what, c.reason)}`);
  return out;
}

/** 幾次什麼、幾筆什麼：是 0 的不說。 */
const amounts = (counts: Record<string, number>): string => Object.entries(counts).filter(([, n]) => n).map(([what, n]) => `${n} ${what}`).join('、');
export function statusLines(s: CollectStatus): string[] {
  const out = [`每天自動收集帳務：${s.on ? '開著' : '關著'}`];
  if (s.broken) out.push('設定檔讀不懂，當成關著：重新跑一次 accounting-auto on');
  if (!s.supported) out.push('這個平台不收集：帳務那支 shioaji 的下單鎖還沒在這個平台驗過');
  if (!s.hasKey) out.push(REASONS.noKey!);
  if (s.confirm.length || s.other) out.push(`先不收集：${s.other ? '登入後看到的帳戶都不認得' : `資料庫是搬來的或換過，${s.confirm.join('、')} 還沒確認是哪個帳戶`}。跑 accounting-confirm`);
  if (s.dbError) out.push(Object.hasOwn(DB_ERRORS, s.dbError) ? DB_ERRORS[s.dbError]! : `帳務資料庫打不開（${/^\w{1,40}$/.test(s.dbError) ? s.dbError : '其他錯誤'}）`);
  if (s.restored) out.push(`${taipei(s.restored.at)} 發現帳務檔${s.restored.why === 'missing' ? '不見了' : '壞了（壞的那一份還留著）'}，改用前一晚的接著收集；少掉的會照平常的方式再查，餘額、交割款與每天的庫存過了時間就補不回來，最近自己寫的也可能少了`);
  for (const a of s.asides) {
    const from = a.file.includes('.damaged') ? '之前當成壞掉收起來的' : '退回上一版時換下來的';
    out.push(a.why ? `${from}帳務檔 ${a.file} 現在讀不了（${a.why === 'tooNew' ? '比較新的版本寫的，更新之後再看' : /^\w{1,40}$/.test(a.why) ? a.why : '其他錯誤'}）：不要刪`
      : `${from}帳務檔 ${a.file} 有 ${amounts({ '次查詢': a.fetches, '筆你自己寫的': a.marks })}是現在沒有的${a.days.length ? `（${a.days.slice(-10).join('、')}${a.days.length > 10 ? `，共 ${a.days.length} 天` : ''}）` : ''}：不要刪，跑 accounting-import --replaced 合併回來`);
  }
  if (s.running) out.push(`正在跑：${s.running.progress}（${s.running.seconds} 秒）`);
  if (s.waiting) out.push(`先等一下：${{ connections: '券商那邊的連線快滿了，不把看盤的擠掉', market: '看盤那邊還沒連上，等它先接好', probe: 'accounting-probe 正在跑', marketLimited: '券商說看盤那邊查太快，兩邊都先停' }[s.waiting]}`);
  if (s.limited) out.push('今天被券商限流，不再查');
  if (s.droppedOut) out.push('收集時看盤一直斷線，這一晚不再查');
  const l = s.last;
  if (l) {
    out.push(`上次：${taipei(l.at)}｜${reasonText(l.reason)}${l.detail && /^[\w、 ]{1,80}$/.test(l.detail) ? `（${l.detail}）` : ''}｜${l.requests} 次查詢、${l.seconds} 秒${l.marketDrops === undefined ? '' : `｜看盤斷線 ${l.marketDrops} 次`}`);
    if (l.pauses) out.push(`  ${pausesText(l.pauses)}`);
    // 金鑰過期時，shioaji 登入不了就自己結束。
    if (l.reason === 'exited' || l.reason === 'timeout') out.push('  連著好幾天都這樣的話，先看帳務的金鑰是不是過期了');
  } else out.push('還沒跑過');
  if (s.pressed) out.push(`上次按「更新」而登入：${taipei(s.pressed.at)}｜到登出 ${s.pressed.seconds} 秒｜看盤斷線 ${s.pressed.marketDrops} 次`, `  ${pausesText(s.pressed.pauses)}`);
  if (s.file) out.push(`帳務檔：${(s.file.bytes / 1024 / 1024).toFixed(1)} MB，${s.file.sealed ? '有加密' : '沒有加密'}`);
  if (s.backedUp !== undefined) out.push(`上次備份到另一台：${taipei(s.backedUp)}`);
  else if (s.host && s.file) out.push('還沒備份到電腦：這台主機壞了，存下來的就沒有了');
  if (s.next !== undefined) out.push(`下一次：${taipei(s.next)}`);
  if (s.prices) out.push(`價格寫法（還沒賣的批和平倉的批，同一天買的比）：一樣 ${s.prices.same}、寫法不同 ${s.prices.near}、不能比 ${s.prices.other}`);
  if (s.backfillError) out.push(`往回補上次停下來的原因：${reasonText(s.backfillError)}。之後的晚上會接著補`);
  if (s.hold && s.prices?.near === 0) out.push('往回補停著：當時比到兩邊的價格寫法不一樣，現在重比沒有了。先不要放行，把這幾行回報');
  else if (s.hold) out.push('往回補停著：兩邊的價格寫法可能不一樣（也可能只是同一天差一檔買了兩筆），先不要放行，把這幾行回報');
  if (s.changes.length) {
    out.push('券商的欄位和預期的不一樣（原文照存，修好之後重算）：');
    for (const c of s.changes) out.push(`  ${TYPE_NAMES[c.type]}的${KIND_NAMES[c.kind]}：${c.why === 'day' ? '上面的日期不是那一天' : c.why === 'empty' ? '應該有內容，卻是空的' : c.field}（${c.day} 起）`);
  }
  for (const a of s.accounts) out.push('', ...accountLines(a));
  if (s.notYet.length) out.push('', `登入看得到、還沒查到過的：${s.notYet.map((a) => name(a.alias, a.type)).join('、')}`);
  return out;
}

export function confirmLines(s: ConfirmStatus): string[] {
  const warn = '下面有帳號的最後兩碼：不要把這一段貼到聊天或給別人。';
  const mapped = s.mapped.map((m) => `  ${name(m.alias, m.type)}：${m.tail === undefined ? '這台沒有這個帳戶' : `帳號最後兩碼 ${m.tail}`}`);
  if (!s.aliases.length) return s.mapped.length ? [warn, '都對好了：', ...mapped] : ['還沒有要確認的帳戶'];
  if (!s.listed) return [`沒有查到帳戶清單${s.error ? `：${s.error === 'connections' ? '券商那邊的連線快滿了，等一下再試' : reasonText(s.error)}` : ''}`];
  return [warn, '只能有一台在收集：舊的那台先跑 accounting-auto off。', '請確認資料庫裡的每一個代稱是券商那邊的哪個帳戶（舊的那台跑 accounting-confirm 看得到）：', ...s.choices.map((c) => `  ${c.n}：${TYPE_NAMES[c.type]}，帳號最後兩碼 ${c.tail}`)];
}
/** 問一個代稱：只列種類一樣的；0 是這台沒有。 */
export function choicesFor(alias: { alias: string; type: AccountType }, choices: ConfirmStatus['choices']): { text: string; allowed: string[] } {
  const allowed = ['0', ...choices.filter((c) => c.type === alias.type).map((c) => String(c.n))];
  return { text: `${name(alias.alias, alias.type)} 是哪一個？輸入 ${allowed.slice(1).join('、') || '—'}，都不是就輸入 0：`, allowed };
}

export const deletedLines = (removed: boolean): string[] => [
  removed ? '這台電腦上的帳務資料、升級前的備份、收集的設定與帳務 shioaji 的檔都刪掉了，每天的收集也關了' : '有的檔刪不掉（可能被別的程式開著）：關掉之後再跑一次',
  '這個指令刪不到的，要自己刪：', '  你匯出過的副本與 CSV', '  別台電腦上的帳務資料、整台電腦的備份', '帳務的金鑰還在保管處：不用了的話，到券商的網站把那一把停掉',
];

export const exportLines = (s: ExportStatus): string[] => [
  `匯出好了：你給的資料夾裡多了一層 ${s.folder}，裡面 ${s.files} 個檔`,
  '裡面是真的持股與金額：不要放進會同步到雲端的資料夾（程式只認得出常見的幾種）、不要傳給別人；accounting-delete 刪不到這一份，不用了要自己刪',
];
/** 匯入之前問：同一個代稱在兩份裡是不是同一個帳戶。 */
export const sameQuestion = (a: Extract<ImportStatus, { ask: unknown }>['ask'][number]): string =>
  `${name(a.account, a.type)}：檔裡的和現在的是同一個帳戶嗎？兩邊都查過的日子裡，已實現有 ${a.same} 筆一樣、${a.differ} 筆只有一邊有。`
  + '不同的帳戶混在一起就分不開；不確定就不要匯入（那一台跑 accounting-confirm 看得到帳號最後兩碼）。是的話輸入 yes：';
const WHAT_NAMES: Readonly<Record<string, string>> = { balance: '餘額', settlements: '交割款', margin: '保證金', positions: '庫存', realized: '已實現' };
/** 核對用的那一張：兩台印的一樣，內容就一樣。 */
export const summaryLines = (s: Summary): string[] => [
  `查詢 ${s.fetches} 次、原始紀錄 ${s.rows} 筆、代號 ${s.symbols} 筆、自己寫的 ${s.marks} 筆`,
  ...s.days.map((d) => `  ${d.account} ${WHAT_NAMES[d.what] ?? d.what}：${d.days} 天（${d.first} 到 ${d.last}）`),
  `內容的核對碼：${s.digest.slice(0, 16)}（格式第 ${s.format} 版；兩台印的版本不一樣就不能比，先更新比較舊的那一台）`,
];
export const importedLines = (s: Exclude<ImportStatus, { ask: unknown }>): string[] => [
  ...(s.restored ? [`這台的帳務檔${s.restored === 'missing' ? '不見了' : '壞了（壞的那一份還留著）'}，先改用前一晚的才匯入：少掉的那一晚，餘額、交割款與庫存可能補不回來`] : []),
  s.fetches || s.symbols || s.marks ? `匯入好了：加了 ${amounts({ '次查詢': s.fetches, '筆原始紀錄': s.rows, '個代號': s.symbols, '筆你自己寫的': s.marks })}，整理層重算過了` : '檔裡的現在都已經有了，沒有加東西',
  ...(s.checked ? [s.checked.missing ? `核對：檔裡還有 ${s.checked.missing} 筆沒有進來，來源那一份先不要刪` : `核對：檔裡的每一筆這裡都找得到${s.checked.same ? '，兩份內容完全一樣' : '（這裡還有別的）'}`, ...summaryLines(s.checked.summary)] : []),
  ...(s.confirm.length ? [`在確認以前不會收集：跑 accounting-confirm，確認 ${s.confirm.join('、')} 是哪個帳戶`] : []),
  ...(s.fetches ? ['同一時間只能有一台在收集：舊的那台先跑 accounting-auto off'] : []),
];
