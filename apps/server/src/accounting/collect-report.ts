// 帳務收集的狀態印出來的樣子（istock-admin accounting-status 等）。只印代稱、日期、個數、原因與欄位名稱：不印代號、金額、股數；
// 帳號的最後兩碼只有 accounting-confirm 印。
import type { ExportStatus, ImportStatus } from './transfer.ts';
import type { AccountStatus, CollectStatus, ConfirmStatus } from './collector.ts';
import { OPEN_FAILURES } from './report.ts';
import type { DueKind } from './schedule.ts';
import { KIND_NAMES } from './shape.ts';
import type { AccountType } from './shape.ts';

const TYPE_NAMES: Readonly<Record<AccountType, string>> = { S: '證券', F: '期貨', H: '複委託' };
const DUE_NAMES: Readonly<Record<DueKind, string>> = { balance: '餘額', settlements: '交割款', margin: '保證金', positions: '庫存', realized: '已實現' };
/** 原因的代碼 → 看得懂的話；http-406 這類照代碼印。 */
const REASONS: Readonly<Record<string, string>> = {
  ...OPEN_FAILURES, ok: '成功', some: '有的沒查到', cancelled: '中途停下來（伺服器停了或開關關掉）', limited: '券商說查太快了，今天不再查', ended: 'shioaji 自己結束了', timeout: '券商太久沒回應',
  otherAccounts: '登入後看到的帳戶都不認得', noAccounts: '登入後沒有看到帳戶', accounts: '帳戶清單查不到', vault: '帳戶的對照存不進保管處', identity: '回應裡的帳號換不乾淨，沒有存', db: '帳務資料庫打不開或寫不進去',
  notRun: '沒有查（伺服器沒開，或開關關著）', suspicious: '可疑，沒有採用', lots_missing: '有的明細沒查到', details: '有的明細沒查到', tooLate: '太晚查到，已經不是那一天的', errmsg: '券商回錯誤訊息', shape: '回應的格式看不懂', format: '回應的格式看不懂',
  notListed: '登入後沒看到這個帳戶', connections: '券商那邊的連線一直很滿，先讓給看盤', market: '等看盤那邊接好', probe: 'accounting-probe 一直在跑', marketLimited: '看盤那邊被券商限流，兩邊都停',
  later: '今晚的時間到了，下一個晚上接著補', done: '補完了', prices: '價格寫法不一樣，停著',
};
export const reasonText = (reason: string): string => (Object.hasOwn(REASONS, reason) ? REASONS[reason]! : /^http-\d{3}$/.test(reason) ? `券商回 HTTP ${reason.slice(5)}` : '其他錯誤');
const CHECKS: Readonly<Record<string, string>> = { close_cost: '平倉稅費', realized: '已實現', realized_lots: '平倉的明細', positions: '庫存', position_lots: '庫存的明細', quantity: '股數', open_lots: '買進的批' };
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
  if (r) out.push(`  已實現：${r.from} 到 ${r.through} 都查過${r.gap ? '，後面還有沒查的' : ''}｜往回補：${{ done: '補完了', limit: '券商不給更早的了', more: '還沒補完', none: '還沒開始' }[a.backfill]}`);
  else out.push('  已實現：還沒查到過');
  if (a.unreadable) out.push(`  看不懂、沒有採用的：${a.unreadable} 件（原文有存，程式修好之後重算）`);
  if (a.suspicious) out.push(`  可疑、等著再查一次：${a.suspicious} 件`);
  if (a.missingLots) out.push(`  平倉的明細沒查齊的：${a.missingLots} 個月`);
  if (a.unknownVenue) out.push(`  找不到市場的：${a.unknownVenue} 檔`);
  const checks = a.checks.reduce((n, c) => n + c.count, 0);
  if (checks) out.push(`  對不上、要看的 ${checks} 件：${a.checks.map((c) => `${CHECKS[c.what] ?? c.what} ${/^[a-z_]+$/.test(c.reason) ? c.reason : '其他'} ${c.count}`).join('、')}`);
  return out;
}

export function statusLines(s: CollectStatus): string[] {
  const out = [`每天自動收集帳務：${s.on ? '開著' : '關著'}`];
  if (s.broken) out.push('設定檔讀不懂，當成關著：重新跑一次 accounting-auto on');
  if (!s.supported) out.push('這個平台不收集：帳務那支 shioaji 的下單鎖還沒在這個平台驗過');
  if (!s.hasKey) out.push(REASONS.noKey!);
  if (s.confirm.length || s.other) out.push(`先不收集：${s.other ? '登入後看到的帳戶都不認得' : `資料庫是搬來的或換過，${s.confirm.join('、')} 還沒確認是哪個帳戶`}。跑 accounting-confirm`);
  if (s.dbError) out.push(`帳務資料庫打不開（${/^\w{1,40}$/.test(s.dbError) ? s.dbError : '其他錯誤'}）`);
  if (s.running) out.push(`正在跑：${s.running.progress}（${s.running.seconds} 秒）`);
  if (s.waiting) out.push(`先等一下：${{ connections: '券商那邊的連線快滿了，不把看盤的擠掉', market: '伺服器剛開，等看盤那邊先接好', probe: 'accounting-probe 正在跑', marketLimited: '券商說看盤那邊查太快，兩邊都先停' }[s.waiting]}`);
  if (s.limited) out.push('今天被券商限流，不再查');
  const l = s.last;
  if (l) {
    out.push(`上次：${taipei(l.at)}｜${reasonText(l.reason)}${l.detail && /^[\w、 ]{1,80}$/.test(l.detail) ? `（${l.detail}）` : ''}｜${l.requests} 次查詢、${l.seconds} 秒${l.connections ? `｜券商那邊的連線：之前 ${l.connections.before ?? '—'}、之後 ${l.connections.after ?? '—'}` : ''}${l.pauseMs === undefined ? '' : `｜伺服器最久停頓 ${l.pauseMs} 毫秒`}`);
    // 金鑰過期時，shioaji 登入不了就自己結束。
    if (l.reason === 'exited' || l.reason === 'timeout') out.push('  連著好幾天都這樣的話，先看帳務的金鑰是不是過期了');
  } else out.push('還沒跑過');
  if (s.next !== undefined) out.push(`下一次：${taipei(s.next)}`);
  if (s.prices) out.push(`價格寫法（還沒賣的批和平倉的批，同一天買的比）：一樣 ${s.prices.same}、寫法不同 ${s.prices.near}、不能比 ${s.prices.other}`);
  if (s.backfillError) out.push(`往回補上次停下來的原因：${reasonText(s.backfillError)}。之後的晚上會接著補`);
  if (s.hold) out.push('往回補停著：兩邊的價格寫法可能不一樣（也可能只是同一天差一檔買了兩筆），先不要放行，把這幾行回報');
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
export const importedLines = (s: Exclude<ImportStatus, { ask: unknown }>): string[] => [
  s.fetches === 0 ? '檔裡的現在都已經有了，沒有加東西' : `匯入好了：加了 ${s.fetches} 次查詢、${s.rows} 筆原始紀錄，整理層重算過了`,
  ...(s.confirm.length ? [`在確認以前不會收集：跑 accounting-confirm，確認 ${s.confirm.join('、')} 是哪個帳戶`] : []),
  ...(s.fetches ? ['同一時間只能有一台在收集：舊的那台先跑 accounting-auto off'] : []),
];
