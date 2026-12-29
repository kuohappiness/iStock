// istock-admin accounting-probe 印出來的樣子（command.ts 的結果換成看得懂的中文）。只印個數、日期、類別與欄位名稱。
import { SHIOAJI_VERSION } from '@istock/adapter-sinopac';
import type { AccountingOpenFailure, ExitInfo } from '@istock/adapter-sinopac';
import type { ProbeResult } from './command.ts';
import type { AccountReport, DateReport, KindReport, StopReason } from './probe.ts';
import { KIND_NAMES } from './shape.ts';
import type { Counts, Kind } from './shape.ts';

export const OPEN_FAILURES: Readonly<Record<AccountingOpenFailure | 'error', string>> = {
  proxy: '伺服器有代理設定，不把金鑰送出去', noKey: '保管處裡沒有帳務的金鑰：先用 set-secret 存 sinopac-accounting.api-key 與 sinopac-accounting.secret-key', // leak-ok: 說明文字，不是金鑰
  sameKey: '帳務的金鑰和看盤的一樣：要另外申請一把', portBusy: '8702 埠被別的程式佔住', unreadable: '查不到誰在聽 8702 埠', binary: 'shioaji 的程式拿不到或雜湊不對', // leak-ok: 說明文字，不是金鑰
  process: 'shioaji 起不來', exited: 'shioaji 自己結束了', listener: '聽那個埠的不是自己開的 shioaji', timeout: '等了兩分鐘還沒登入好', info: '問不到 shioaji 的狀態',
  simulation: 'shioaji 說自己是模擬模式', unlocked: '下單鎖沒有開', cancelled: '伺服器要停了', error: '出錯了',
};
const STOPS: Readonly<Record<StopReason, string>> = {
  cancelled: '伺服器要停了', tooLong: '超過 15 分鐘', limited: '券商說查太快了（HTTP 429）', ended: 'shioaji 自己結束了', failing: '每個帳戶的每一種都查不到',
};
const FORMS: Readonly<Record<string, string>> = { day: '只有日期（YYYY-MM-DD）', compact: '只有日期（YYYYMMDD）', withTime: '有時刻', empty: '空的', other: '看不懂' };

const CONDS: Readonly<Record<string, string>> = { Cash: '現股', MarginTrading: '融資', ShortSelling: '融券' };

const counts = (c: Counts, names: Readonly<Record<string, string>> = {}): string => {
  const list = Object.entries(c).filter(([, n]) => n > 0);
  return list.length ? list.map(([k, n]) => `${names[k] ?? k} ${n}`).join('、') : '沒有';
};
const dates = (d: DateReport): string => `${counts(d.forms as Counts, FORMS)}｜最早 ${d.first ?? '—'}、最晚 ${d.last ?? '—'}｜今天 ${d.today}、今天以後 ${d.future}、週末 ${d.weekend}`;
const lots = (l: { whole: number; odd: number; mixed: number }): string => `整張 ${l.whole}、不到一張 ${l.odd}、整張帶零股 ${l.mixed}`;
const exitText = (exit: ExitInfo): string => `結束代碼 ${exit.code ?? '—'}${exit.kinds.length ? `，種類 ${exit.kinds.join('、')}` : ''}${exit.codes.length ? `，錯誤碼 ${exit.codes.join('、')}` : ''}`;
const kindLine = (kind: Kind, k: KindReport): string => {
  const f = k.fields;
  const typed = (type: string) => Object.entries(f?.types ?? {}).filter(([, t]) => t.split('|').includes(type)).map(([n]) => n);
  const listed = (name: string, list: string[]) => (list.length ? `｜${name}：${list.join('、')}` : '');
  const fields = f ? `｜欄位${f.missing.length ? `少 ${f.missing.join('、')}` : '齊'}${f.extra ? `、多 ${f.extra} 個` : ''}${listed('文字的', typed('string'))}${listed('有 null 的', typed('null'))}` : '';
  return `  ${KIND_NAMES[kind]}：${k.ok ? (k.ok === k.calls ? '查得到' : `${k.calls} 次裡 ${k.ok} 次查得到`) : '查不到'}，${k.rows} 筆${fields}${Object.keys(k.errors).length ? `｜錯誤：${counts(k.errors)}` : ''}`;
};

function accountLines(a: AccountReport): string[] {
  const out = [`${a.label}（${a.type === 'S' ? '證券' : a.type === 'F' ? '期貨' : '複委託'}）${a.signed === false ? '｜還沒簽 API 的同意書' : ''}`];
  for (const kind of Object.keys(KIND_NAMES) as Kind[]) if (a.kinds[kind]) out.push(kindLine(kind, a.kinds[kind]));
  if (a.balance) out.push(`  餘額：${a.balance.errmsg ? '有錯誤訊息' : '沒有錯誤訊息'}，日期${FORMS[a.balance.date]}`);
  if (a.settlements && Object.keys(a.settlements.t).length) out.push(`  交割款：${counts(a.settlements.t)}｜${dates(a.settlements.date)}`);
  const p = a.positions;
  if (p?.rows) {
    out.push(`  庫存：方向 ${counts(p.direction)}｜種類 ${counts(p.cond)}｜${lots(p.lots)}｜同一檔分成兩列以上 ${p.splitCodes} 檔｜代號、種類、方向重複 ${p.duplicates} 組`);
    for (const [kind, c] of Object.entries(p.unrealized)) out.push(`  未實現（${CONDS[kind] ?? kind}）扣了什麼：${counts(c)}`);
  }
  const l = a.lots;
  if (l?.rows || l?.empty) {
    out.push(`  庫存明細：看了 ${l.checked}／${l.positions} 檔，空的 ${l.empty}｜${l.rows} 批｜股數加總相等 ${l.sumEqual} 檔、損益加總相等 ${l.pnlEqual} 檔、代號不一樣 ${l.codeMismatch} 列`);
    out.push(`    日期：${dates(l.date)}`);
    out.push(`    方向 ${counts(l.direction)}｜種類 ${counts(l.cond)}｜價格是 0 的 ${l.zeroPrice}、手續費是 0 的 ${l.zeroFee}、有除權息的 ${l.exDividend}、手續費多於股數該有的 ${l.feeOver}`);
    if (l.partial) out.push(`    賣掉過一部分的 ${l.partial.rows} 批，其中手續費多於剩下股數該有的 ${l.partial.feeOver} 批`);
    out.push(`    重複：日期＋代號＋書號 ${l.duplicates.dateSeq} 組、再加價格與股數 ${l.duplicates.dateSeqPrice} 組、全部的欄位 ${l.duplicates.all} 組｜同一個書號出現在不同天 ${l.seqAcrossDays} 個`);
  }
  if (a.recent) out.push(`  最近的已實現（第 1 次那天的前 7 天到今天）：${a.recent.rows} 筆，日期是第 1 次那天的 ${a.recent.onFirstDay} 筆`);
  const r = a.realized;
  if (r) {
    const end = { emptyMonths: '連續 24 個月是空的', maxMonths: '查到 15 年前', errors: '連續 3 次失敗', unfinished: '沒查完' }[r.end];
    out.push(`  已實現往回查：${r.months} 個月（停在：${end}），有資料的 ${r.monthsWithRows} 個月，最早 ${r.firstMonth ?? '—'}，共 ${r.rows} 筆｜種類 ${counts(r.cond)}｜${lots(r.lots)}`);
    if (r.rows) out.push(`    日期：${dates(r.date)}｜不在查的月份裡 ${r.outOfRange} 筆`);
    if (r.rows) out.push(`    重複：日期＋代號＋書號 ${r.duplicates.dateCodeSeq} 組、再加價格、股數與種類 ${r.duplicates.plusPriceQuantity} 組、全部的欄位 ${r.duplicates.all} 組｜同一個書號出現在不同天 ${r.seqAcrossDays} 個`);
    for (const [name, x] of [['一年', r.long.year], ['三年', r.long.threeYears]] as const) {
      out.push(`    一次查${name}：${x.ok ? `${x.rows} 筆，${x.same === undefined ? '分月沒查齊，不能比' : x.same ? '和分月加起來一樣' : `和分月加起來（${x.monthly}）不一樣`}` : `查不到（${x.error}）`}`);
    }
  }
  const d = a.realizedLots;
  if (d) {
    out.push(`  已實現明細：看了 ${d.checked} 筆，空的 ${d.empty}｜${d.rows} 批｜股數加總相等 ${d.sumEqual} 筆、代號不一樣 ${d.codeMismatch} 列｜當沖欄 ${counts(d.tradeType)}｜種類 ${counts(d.cond)}`);
    out.push(`    日期：${dates(d.date)}｜當沖的 ${d.dayTradeRows} 批裡，和平倉同一天的 ${d.dayTradeSameDay} 批`);
    for (const [kind, k] of Object.entries(d.byKind)) {
      out.push(`    ${CONDS[kind] ?? kind} ${k.checked} 筆：損益扣了什麼 ${counts(k.pnl)}｜成本欄是 ${counts(k.cost)}｜手續費占建立金額 ${counts(k.fee)}｜稅占賣出金額 ${counts(k.tax)}`);
    }
    out.push(`    重複：日期＋代號＋書號 ${d.duplicates.dateSeq} 組、再加價格與股數 ${d.duplicates.dateSeqPrice} 組、全部的欄位 ${d.duplicates.all} 組`);
  }
  return out;
}

/** 三項分開看：登入、行情連線、帳務查不查得到（行情連線斷了，帳務不一定跟著查不到）。 */
export function verdict(result: ProbeResult): { login: boolean; market: boolean; accounting: 'all' | 'some' | 'none' } {
  const kinds = (result.report?.detail ?? []).flatMap((a) => Object.values(a.kinds));
  const ok = kinds.filter((k) => k.ok > 0).length;
  return {
    login: result.opened && !!result.report && result.report.accountsError === undefined && result.report.detail.length > 0,
    market: result.report?.health.end === '正常', accounting: kinds.length && ok === kinds.length ? 'all' : ok ? 'some' : 'none',
  };
}

export function probeLines(result: ProbeResult): string[] {
  const out = [`帳務探針 ${result.run === 'test' ? '試跑' : `第 ${result.run} 次`}｜${result.day} ${result.time}`];
  if (result.blocked) return [...out, '結果裡看得到不該印的字（帳號、姓名或金鑰），整份不印：把這一行回報就好'];
  const v = verdict(result);
  out.push(
    `登入：${v.login ? '成功' : '沒成功'}`,
    `行情連線：${v.market ? '還在' : `沒有（開始 ${result.report?.health.start ?? '沒查'}、結束 ${result.report?.health.end ?? '沒查'}）`}`,
    `帳務查詢：${{ all: '每一種都查得到', some: '有的查不到（看下面）', none: '都查不到' }[v.accounting]}`,
  );
  const f = result.failure;
  if (f) out.push(`原因：${OPEN_FAILURES[f.reason]}${f.detail ? `（${f.detail === 'vault' ? '比對用的隨機值存不進保管處' : f.detail}）` : ''}${f.exit ? `｜${exitText(f.exit)}` : ''}`);
  const r = result.report;
  if (r) {
    if (r.accountsError) out.push(`帳戶清單查不到：${r.accountsError}`);
    if (r.stopped) out.push(`沒查完就停了：${STOPS[r.stopped]}`);
    out.push('', `帳戶：證券 ${r.accounts.S}、期貨 ${r.accounts.F}、複委託 ${r.accounts.H}、其他 ${r.accounts.other}`);
    for (const a of r.detail) out.push(...accountLines(a));
    if (r.codes) out.push(`代號在哪個市場：${r.codes.listOk ? '' : '清單沒查成；'}${r.codes.listTruncated ? '清單沒查完；' : ''}共 ${r.codes.total} 檔｜${counts(r.codes.found, { TSE: '上市', OTC: '上櫃', OES: '興櫃' })}`);
  }
  if (result.compare) {
    out.push('', '和前面幾次比（只比筆數與每個欄位變了沒）：');
    for (const c of result.compare) {
      const [label, kind] = c.key.split('.') as [string, Kind | 'recent'];
      const changed = c.changed.map((x) => `和第 ${x.run} 次${x.fields === null ? '不能比（有一次沒查到）' : x.fields.length ? `不一樣：${x.fields.join('、')}` : '一樣'}`);
      out.push(`  ${label} ${kind === 'recent' ? '最近的已實現' : KIND_NAMES[kind]}：筆數 ${c.rows.map((n) => n ?? '—').join(' → ')}｜${changed.join('；')}`);
    }
  }
  const m = result.market;
  out.push(
    '', `帳務的 shioaji（${SHIOAJI_VERSION}）：啟動加登入 ${result.startSeconds} 秒，全部 ${result.totalSeconds} 秒，送了 ${r?.requests ?? 0} 次查詢，記憶體最多 ${result.memoryMB ?? '—'} MB，登出：${{ ok: '成功', failed: '失敗', timeout: '逾時', skipped: '沒跑' }[result.logout ?? 'skipped']}`,
    `看盤那支：${m.samePid ? '還是同一個程序' : '換過程序'}，這段時間斷了 ${m.drops} 次，現在${m.connected ? '連著' : '沒連上'}`,
  );
  const c = result.connections;
  if (c) out.push(`永豐那邊的連線（一個人最多 5 條）：開始前 ${c.before ?? '—'} 條、查詢時 ${r?.connections ?? '—'} 條、登出 ${c.waited} 秒後 ${c.after ?? '—'} 條`);
  const l = result.left;
  const personal = l?.compared ? `有帳號的 ${l.account} 個、身分證字號的 ${l.person} 個、姓名的 ${l.name} 個` : '有沒有帳號、身分證字號與姓名沒辦法比（沒查到帳戶清單，不知道是什麼）';
  if (l) out.push(`它留下的 ${l.files} 個檔裡，${personal}、金鑰開頭的 ${l.key} 個${l.unread ? `，${l.unread} 個讀不到` : ''}；${l.removed ? '已經全部刪掉' : '有的刪不掉，下次重開伺服器再刪'}`);
  if (result.notes?.includes('noSecond')) out.push('第 2 次（同一天 20:30 以後）沒跑，只能和第 1 次比');
  if (result.notes?.includes('late')) out.push('這一次在 08:30 以後才跑，看不出清晨還沒開盤時的樣子');
  out.push({ kept: result.run === '3' ? '這次有的沒查到，比對用的雜湊先留著：今天可以再跑一次 3；過了今天會自己刪掉' : '留下比對用的雜湊（算它用的隨機值另外放在保管處），給後面的次數比；過了隔天會自己刪掉', deleted: '比完了，比對用的雜湊已經刪掉', earlier: '這次沒有留下東西；前面幾次的雜湊還在，可以再跑一次這一次的', none: '沒有留下任何東西' }[result.saved]);
  return out;
}

/** 結束代碼：帳務有任何一種查不到、沒查完就是 1。 */
export const probeExit = (result: ProbeResult): number => (!result.blocked && verdict(result).accounting === 'all' && !result.report?.stopped && !result.failure ? 0 : 1);
