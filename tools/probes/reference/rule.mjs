// 探針（改善第 21 項，唯讀）：冷門股前一天沒成交時，隔天的參考價是不是照「最後揭示買賣價」調整，舊的換日規則（core.ts 的 detectActions）會誤記幾筆。
// 只抓證交所 MI_INDEX 與櫃買 dailyQuotes 的公開收盤行情（每 2.5 秒一個請求），只印筆數與欄位名稱，不印代號與價格；不讀也不寫伺服器的資料。
// 用法：node tools/probes/reference/rule.mjs [交易日數，預設 60]；node tools/probes/reference/rule.mjs --fixture <資料夾> [天數] 用存好的回應試。
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const fixtureDir = args[0] === '--fixture' ? args[1] : undefined;
const WANT = Number(fixtureDir ? args[2] ?? 60 : args[0] ?? 60);
const GAP_MS = 2500;
const UA = 'Mozilla/5.0 (compatible; istock-history/0.1)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fmt = (d) => d.toISOString().slice(0, 10);
const url = (venue, day) => venue === 'TWSE'
  ? `https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?${new URLSearchParams({ date: day.replaceAll('-', ''), type: 'ALLBUT0999', response: 'json' })}`
  : `https://www.tpex.org.tw/www/zh-tw/afterTrading/dailyQuotes?${new URLSearchParams({ date: day.replaceAll('-', '/'), response: 'json' })}`;

let lastAt = 0;
async function get(venue, day) {
  if (fixtureDir) {
    const f = join(fixtureDir, `${venue}-${day}.json`);
    return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : { stat: '查無資料' };
  }
  const wait = lastAt + GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastAt = Date.now();
  const res = await fetch(url(venue, day), { headers: { 'User-Agent': UA, Accept: 'application/json' } });
  if (res.status !== 200) throw new Error(`${venue} ${day} HTTP ${res.status}`);
  return JSON.parse(await res.text());
}

const strip = (s) => String(s ?? '').replace(/<[^>]*>/g, '').replaceAll(',', '').trim();
const num = (s) => { const t = strip(s); return /^-?\d+(\.\d+)?$/.test(t) ? Math.round(Number(t) * 10000) : undefined; };
const pos = (v) => (v !== undefined && v > 0 ? v : undefined);

function table(body) {
  const tables = Array.isArray(body.tables) ? [...body.tables] : [];
  for (const k of Object.keys(body)) { const n = /^fields(\d+)$/.exec(k)?.[1]; if (n) tables.push({ fields: body[k], data: body[`data${n}`] }); }
  if (Array.isArray(body.fields)) tables.push({ fields: body.fields, data: body.data });
  for (const t of tables) {
    if (!t || !Array.isArray(t.fields) || !Array.isArray(t.data)) continue;
    const f = t.fields.map(String);
    const col = (re) => f.findIndex((n) => re.test(n));
    const c = { code: col(/代號/), close: col(/收盤/), volume: col(/成交股數/), sign: col(/漲跌\(\+\/-\)/), diff: col(/漲跌價差/), chg: col(/^漲跌$/), bid: col(/買價/), ask: col(/賣價/), nextRef: col(/次日參考價/) };
    if (c.code >= 0 && c.close >= 0 && c.volume >= 0) return { fields: f, rows: t.data, c };
  }
  return undefined;
}

const isStock = (code) => /^\d{4}$/.test(code) || /^00\d{2,4}[A-Z]?$/.test(code);

async function collect(venue) {
  const days = [];
  const schema = new Set();
  const d = new Date(Date.UTC(2026, 11, 12));
  if (!fixtureDir) { const now = new Date(Date.now() + 8 * 3600e3); d.setTime(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1)); }
  for (let tries = 0; days.length < WANT && tries < WANT * 2 + 20; tries++, d.setUTCDate(d.getUTCDate() - 1)) {
    const wd = d.getUTCDay();
    if (wd === 0 || wd === 6) continue;
    const day = fmt(d);
    const body = await get(venue, day);
    const t = body && typeof body === 'object' ? table(body) : undefined;
    if (!t || !t.rows.length) continue;
    schema.add(t.fields.join('|'));
    const rows = new Map();
    for (const r of t.rows) {
      const code = strip(r[t.c.code]);
      if (!isStock(code)) continue;
      const vol = num(r[t.c.volume]);
      const close = pos(num(r[t.c.close]));
      const traded = close !== undefined && vol !== undefined && vol > 0;
      const signText = t.c.sign >= 0 ? strip(r[t.c.sign]) : '';
      const chgText = t.c.chg >= 0 ? strip(r[t.c.chg]) : '';
      const event = /X/i.test(signText) || /除|權|息/.test(chgText);
      let ref;
      if (venue === 'TWSE' && traded && !event && t.c.diff >= 0) {
        const diff = num(r[t.c.diff]);
        if (diff !== undefined) ref = close - (signText.includes('-') ? -diff : signText.includes('+') ? diff : 0);
      }
      rows.set(code, { traded, close: traded ? close : undefined, ref, event, bid: pos(num(r[t.c.bid])), ask: pos(num(r[t.c.ask])), nextRef: t.c.nextRef >= 0 ? pos(num(r[t.c.nextRef])) : undefined });
    }
    days.push({ day, rows });
    process.stderr.write(`${venue} ${day} ok\n`);
  }
  days.reverse();
  return { days, schema: [...schema] };
}

/** 交易所的規則：前一天沒收盤價時，最高買進 > 前一天的基準就用它；最低賣出 < 前一天的基準就用它；都不是就沿用。 */
const ruleNext = (prevRef, bid, ask) => (bid !== undefined && bid > prevRef ? bid : ask !== undefined && ask < prevRef ? ask : prevRef);

function analyze(venue, days) {
  const out = { tradingDays: days.length, first: days[0]?.day, last: days.at(-1)?.day, stockDays: 0, refKnown: 0, noTradeYesterday: 0,
    refKnownAfterNoTrade: 0, equalsLastClose: 0, differsFromLastClose: 0, differsAndMatchesRule: 0, differsUnexplained: 0, matchesRule: 0,
    exchangeEventFlags: 0, falseEventsIfMemory: 0, instrumentsWithFalse: 0, instrumentsWith2plus: 0, traded2DaysCheck: { known: 0, equalsPrevClose: 0 } };
  const codes = new Set(days.flatMap((x) => [...x.rows.keys()]));
  for (const code of codes) {
    let lastClose; let prevRow; let prevRef; let falseHere = 0;
    for (let i = 0; i < days.length; i++) {
      const row = days[i].rows.get(code);
      if (!row) { prevRow = undefined; prevRef = undefined; continue; }
      out.stockDays++;
      if (row.event) out.exchangeEventFlags++;
      // 今天的參考價：上櫃從前一天那列的「次日參考價」，上市從今天的收盤−漲跌價差（只有有成交、不是除權息的日子）。
      const ref = venue === 'TPEX' ? prevRow?.nextRef : row.ref;
      if (ref !== undefined) out.refKnown++;
      if (prevRow && prevRow.traded && ref !== undefined && !row.event) {
        out.traded2DaysCheck.known++;
        if (ref === prevRow.close) out.traded2DaysCheck.equalsPrevClose++;
      }
      if (prevRow && !prevRow.traded && lastClose !== undefined) {
        out.noTradeYesterday++;
        const predicted = prevRef !== undefined ? ruleNext(prevRef, prevRow.bid, prevRow.ask) : undefined;
        if (ref !== undefined && !row.event) {
          out.refKnownAfterNoTrade++;
          if (predicted !== undefined && predicted === ref) out.matchesRule++;
          if (ref === lastClose) out.equalsLastClose++;
          else {
            out.differsFromLastClose++;
            if (predicted === ref) { out.differsAndMatchesRule++; out.falseEventsIfMemory++; falseHere++; } else out.differsUnexplained++;
          }
        }
      }
      // 明天要用的「今天的基準」：知道的用知道的；不知道（上市今天沒成交）就照規則從昨天推。
      let todayRef = ref;
      if (todayRef === undefined && prevRow && prevRef !== undefined) todayRef = prevRow.traded ? prevRow.close : ruleNext(prevRef, prevRow.bid, prevRow.ask);
      if (todayRef === undefined && prevRow?.traded && !row.event) todayRef = prevRow.close;
      prevRef = row.event ? undefined : todayRef;
      if (row.traded) lastClose = row.close;
      prevRow = row;
    }
    if (falseHere) out.instrumentsWithFalse++;
    if (falseHere >= 2) out.instrumentsWith2plus++;
  }
  return out;
}

const result = {};
for (const venue of ['TWSE', 'TPEX']) {
  try {
    const { days, schema } = await collect(venue);
    result[venue] = { schema, ...analyze(venue, days) };
  } catch (e) {
    result[venue] = { error: e instanceof Error ? e.message : String(e) };
  }
}
console.log(JSON.stringify(result, null, 2));
