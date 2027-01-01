// 假的帳務 `shioaji`（docs/tasks/accounting.md 第 0 段）：只回帳務那支的允許清單，資料是寫死的虛構帳務（88xx 代號、假帳號）。
// 每個回應裡的文字與數字都記在 sent：測試拿它確認輸出、log、留下的檔裡一個都沒有（AC-0-1）。
// 明細照官方的規則：編號指的是「上一次清單」裡的那一筆，中間查過別的清單就對不到。
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { isAccountingAllowed } from '@istock/adapter-sinopac';

type Body = Record<string, unknown>;
export const FAKE_PERSON = { person_id: 'Z299999999', username: '虛構甲乙' }; // leak-ok: 自編的假資料
const account = (type: string, id: string) => ({ account_type: type, broker_id: '9X9Z', account_id: id, signed: true, ...FAKE_PERSON });

const stock = (id: number, over: Body): Body => ({ id, direction: 'Buy', yd_quantity: 0, cond: 'Cash', margin_purchase_amount: 0, collateral: 0, short_sale_margin: 0, interest: 0, ...over });
/** 庫存的一批：price 寫一股的價格，回的照券商是整批的付出成本；有融資金額的只回自備款。 */
const lot = (over: Body): Body => ({ direction: 'Buy', last_price: 0, pnl: 0, currency: 'TWD', fee: 0, cond: 'Cash', ex_dividends: 0, interest: 0, margintrading_amt: 0, collateral: 0, ...over, price: (over.price as number) * (over.quantity as number) - ((over.margintrading_amt as number | undefined) ?? 0) });
const sold = (over: Body): Body => ({ currency: 'TWD', rep_margintrading_amt: 0, rep_collateral: 0, rep_margin: 0, shortselling_fee: 0, ex_dividend_amt: 0, interest: 0, trade_type: 'Common', cond: 'Cash', ...over });
const closed = (over: Body): Body => ({ pr_ratio: 0.12345, pnl_pct: 12.345, cond: 'Cash', seqno: 'Q00777', ...over });

/** 證券帳戶的庫存：57 張（未實現扣了稅）、321 股零股（沒扣）、同一檔另有融資、一檔融券。 */
const POSITIONS: Body[] = [
  stock(0, { code: '8801', quantity: 57_000, price: 50, last_price: 60, pnl: 570_000 - 10_260, yd_quantity: 57_000 }),
  stock(1, { code: '8802', quantity: 321, price: 123.5, last_price: 111.5, pnl: -3852 }),
  stock(2, { code: '8802', quantity: 43_000, price: 118.5, last_price: 111.5, pnl: -301_234, cond: 'MarginTrading', margin_purchase_amount: 3_057_000, collateral: 0, interest: 4567 }),
  stock(3, { code: '8803', quantity: 38_000, price: 77.7, last_price: 71.1, pnl: 249_876, cond: 'ShortSelling', direction: 'Sell', short_sale_margin: 2_657_340, collateral: 2_952_600 }),
];
const LOTS: Body[][] = [
  // 第二批原本 88 張、賣掉 57 張剩 31 張，手續費還是 88 張的。
  [lot({ date: '2026-11-02', code: '8801', quantity: 26_000, price: 50, dseq: 'A7001', fee: 1852, pnl: 255_320 }), lot({ date: '2026-11-03', code: '8801', quantity: 31_000, price: 50, dseq: 'A7002', fee: 6270, pnl: 304_420 })],
  [lot({ date: '2026-11-03', code: '8802', quantity: 300, price: 123.5, dseq: 'A7002', fee: 52, pnl: -3600 }), lot({ date: '2026-12-01', code: '8802', quantity: 21, price: 0, dseq: '', fee: 0, pnl: -252 })],
  [lot({ date: '2026-11-04', code: '8802', quantity: 43_000, price: 118.5, dseq: 'A7003', fee: 7261, pnl: -301_234, interest: 234, cond: 'MarginTrading', margintrading_amt: 3_057_000 })],
  [],
];
/** 已實現：[列, 明細]。2024-12 那一筆隔了 21 個月沒有資料：探針往回查，連續 24 個月是空的才停。 */
type Closed = [Body, Body[]];
const CLOSED: Closed[] = [
  // 賣 57 張：賣出 3,420,000 減成本 2,850,000 減手續費 8,934 減稅 10,260。當沖：毛利 13,800 減 2,047 減 1,087。
  [closed({ date: '2026-12-28', code: '8801', quantity: 57_000, price: 60, dseq: 'B8001', pnl: 550_806 }), [sold({ date: '2026-11-03', code: '8801', quantity: 57_000, dseq: 'A7002', price: 50, cost: 2_850_000, fee: 8934, tax: 10_260 })]],
  [closed({ date: '2026-10-15', code: '8804', quantity: 23_000, price: 31.5, dseq: 'B8002', pnl: 10_666 }), [sold({ date: '2026-10-15', code: '8804', quantity: 23_000, dseq: 'A7004', price: 30.9, cost: 710_700, fee: 2047, tax: 1087, trade_type: 'DayTrade' })]],
  [closed({ date: '2026-10-15', code: '8804', quantity: 23_000, price: 31.5, dseq: 'B8002', pnl: 10_666 }), [sold({ date: '2026-10-15', code: '8804', quantity: 23_000, dseq: 'A7004', price: 30.9, cost: 710_700, fee: 2047, tax: 1087, trade_type: 'DayTrade' })]],
  [closed({ date: '2024-12-31', code: '8809', quantity: 789, price: 15.55, dseq: 'B8001', pnl: 4321, cond: 'ShortSelling' }), [sold({ date: '2024-12-02', code: '8809', quantity: 789, dseq: 'A7005', price: 21.21, cost: 16_734, fee: 45, tax: 50, shortselling_fee: 50, cond: 'ShortSelling' })]],
];
const FUTURE = { id: 0, code: 'ZZF7', direction: 'Buy', quantity: 1, price: 23_456, last_price: 23_567, pnl: 22_222 };
const MARGIN_FIELDS = `yesterday_balance today_balance deposit_withdrawal fee tax initial_margin maintenance_margin margin_call risk_indicator royalty_revenue_expenditure equity equity_amount
  option_openbuy_market_value option_opensell_market_value option_open_position option_settle_profitloss future_open_position today_future_open_position future_settle_profitloss available_margin
  plus_margin plus_margin_indicator security_collateral_amount order_margin_premium collateral_amount`.trim().split(/\s+/);

export interface FakeAccounting {
  port: number;
  key: string;
  secret: string;
  requests: { path: string; body: Body }[];
  violations: string[];
  /** 回應裡出現過的每個文字與數字（欄位的值；列舉、日期、旗標不算）。 */
  sent: Set<string>;
  /** 這個帳務路徑之後都回這個狀態碼，內文帶著帳號與金額（確認不會印出來）。 */
  fail: Map<string, { status: number; code?: string; times?: number }>;
  /** 這幾種（現股、融券……）的已實現明細一律查不到。 */
  failDetails: Set<unknown>;
  /** 這幾個帳戶每一種都查不到。 */
  failAccounts: Set<string>;
  /** 這個路徑收到之後一直不回（要等 drop 才斷）。 */
  hang: Set<string>;
  /** 這種請求收到之後一直不回，連線還在。 */
  stuck: ((path: string, body: Body) => boolean) | undefined;
  simulation: boolean;
  locked: boolean;
  healthy: boolean;
  /** 券商那邊變了：餘額與交割款改掉（第 3 次比得出來）。 */
  changed: boolean;
  accounts: Body[];
  /** 證券帳戶的已實現：[列, 明細]。 */
  closed: Closed[];
  /** 賣光了：證券帳戶沒有庫存。 */
  soldOut: boolean;
  /** 收集的測試用：餘額不帶那個名稱裡有身分證字號的欄位（換不乾淨，整次不存）；換掉哪一個路徑的回應（回 undefined 就照原本的；丟出一個數字就是回那個狀態碼）；真的 shioaji 重開之後，明細的編號就沒用了。 */
  clean: boolean;
  override: ((path: string, body: Body) => unknown) | undefined;
  forget(): void;
  /** 餘額上寫的日期。 */
  today: () => string;
  /** 真的程序結束時連線會斷：假的由測試叫。 */
  drop(): void;
  close(): Promise<void>;
}

/** 不算「券商的內容」：列舉、幣別、日期、旗標、很短的數字。 */
const PLAIN = /^(Buy|Sell|Cash|Netting|MarginTrading|ShortSelling|Common|DayTrade|Trade|NonTrade|TWD|USD|S|F|H|TSE|OTC|OES|\d{4}-\d{2}-\d{2}|true|false|-?\d{1,2}|)$/;

export async function startFakeAccounting(keyStart = 'acc'): Promise<FakeAccounting> {
  const key = `${keyStart}${randomBytes(12).toString('hex')}`;
  const secret = `sec${randomBytes(12).toString('hex')}`;
  const sent = new Set<string>();
  const note = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(note);
    else if (value && typeof value === 'object') Object.values(value).forEach(note);
    else if (value !== null && value !== undefined && !PLAIN.test(String(value))) sent.add(String(value));
  };
  /** 每個帳戶上一次的清單：明細的編號指的是它。 */
  let cache: { path: string; account: unknown; rows: Body[]; details: Body[][] } | undefined;
  const list = (path: string, id: unknown, rows: Body[], details: Body[][]) => { cache = { path, account: id, rows, details }; return rows; };
  const detail = (path: string, body: Body) => (cache?.path === path && cache.account === body.account_id ? cache.details[body.detail_id as number] ?? [] : []);
  const fake: FakeAccounting = {
    port: 0, key, secret, requests: [], violations: [], sent, fail: new Map(), hang: new Set(), stuck: undefined, failAccounts: new Set(), failDetails: new Set(), soldOut: false, clean: false, override: undefined, forget: () => { cache = undefined; }, today: () => '2026-12-28', drop: () => server.closeAllConnections(), simulation: false, locked: true, healthy: true, changed: false, closed: CLOSED,
    accounts: [account('S', '7654321'), account('F', '7650987'), account('H', '7651234')],
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
  const reply = (path: string, b: Body, query: URLSearchParams): unknown => {
    const id = b.account_id;
    switch (path) {
      case '/api/v1/auth/accounts': return fake.accounts;
      case '/api/v1/auth/usage': return { connections: 2, bytes: 1, limit_bytes: 2, remaining_bytes: 1 };
      case '/api/v1/data/contracts': return { contracts: query.get('page') === '1' ? [{ code: '8801', exchange: 'TSE' }, { code: '8802', exchange: 'OTC' }, { code: '8804', exchange: 'OES' }, { code: '8899', exchange: 'TSE' }] : [], total: 4, max_page: 1 };
      case '/api/v1/portfolio/account_balance': return b.account_type === 'H' ? { account_type: 'H', currency: 'USD', balance: '8765.43', buying_power: '8111.22' } : { acc_balance: fake.changed ? 1_234_999 : 1_234_567, date: fake.today(), errmsg: '', ...(fake.clean ? {} : { [`note_${FAKE_PERSON.person_id}`]: '7654321' }) };
      case '/api/v1/portfolio/margin': return Object.fromEntries(MARGIN_FIELDS.map((f, i) => [f, 456_700 + i]));
      case '/api/v1/portfolio/settlements': return b.account_type === 'S' ? [{ date: '2026-12-28', amount: fake.changed ? -98_111 : -98_765, T: 0 }, { date: '2026-12-29', amount: 0, T: 1 }, { date: '2026-12-30', amount: 3_400_806, T: 2 }] : [];
      case '/api/v1/portfolio/position_unit':
        if (b.account_type === 'S') return fake.soldOut ? list('position', id, [], []) : list('position', id, POSITIONS, LOTS);
        if (b.account_type === 'F') return list('position', id, [FUTURE], [[{ date: '2026-12-24', code: 'ZZF7', quantity: 1, price: 23_456, last_price: 23_567, dseq: 'F6001', direction: 'Buy', pnl: 22_222, currency: 'TWD', fee: 234, entry_quantity: 1 }]]);
        return list('position', id, [{ id: 0, account_type: 'H', code: 'ZZUS', direction: 'Buy', quantity: '12.345', price: '101.01', cost_basis: '1246.96', market_price: '111.11', market_value: '1371.65', pnl: '124.69', pnl_pct: '9.99', currency: 'USD', base_currency: 'TWD' }],
          [[['Trade', '12.300'], ['NonTrade', '0.045']].map(([kind, q]) => ({ account_type: 'H', code: 'ZZUS', quantity: q, original_quantity: '13.987', acquired_date: '2026-09-09', acquisition_type: kind, price: '101.01', cost: '1242.42', market_price: '111.11', pnl: '62.345', settlement_currency: 'USD', currency: 'USD', base_currency: 'TWD' }))]);
      case '/api/v1/portfolio/position_detail': return detail('position', b);
      case '/api/v1/portfolio/profit_loss': {
        let hit = b.account_type === 'S' ? fake.closed.filter(([r]) => (r.date as string) >= (b.begin_date as string) && (r.date as string) <= (b.end_date as string)) : [];
        // 期間超過兩年：默默只給最近的兩筆（探針要看得出來）。
        if (Date.parse(b.end_date as string) - Date.parse(b.begin_date as string) > 731 * 86_400_000) hit = hit.slice(0, 2);
        return list('closed', id, hit.map(([r], i) => ({ id: i, ...r })), hit.map(([, d]) => d));
      }
      case '/api/v1/portfolio/profit_loss_detail': return detail('closed', b);
      case '/api/v1/portfolio/list_dividends': return [{ account_type: 'H', code: 'ZZUS', pay_date: '2026-06-06', record_date: '2026-05-05', quantity: '12.300', gross_amount: '33.33', withholding_tax: '9.999', net_amount: '23.331', currency: 'USD', base_currency: 'TWD', settlement_currency: 'USD' }];
      default: return undefined;
    }
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '', 'http://x');
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const send = (status: number, value: unknown) => { res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); };
      const path = url.pathname;
      if (path === '/api/v1/info') { send(200, { simulation: fake.simulation, agent_harness: { enabled: fake.locked, mode: 'all', bootstrap: 'one_shot_ipc' } }); return; }
      if (path === '/api/v1/health') { send(fake.healthy ? 200 : 503, { session_recovering: !fake.healthy }); return; }
      const body = (chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) as Body;
      fake.requests.push({ path, body });
      if (!isAccountingAllowed(req.method ?? '', path)) { fake.violations.push(path); send(404, {}); return; }
      if (req.headers.authorization !== `Bearer ${key}:${secret}`) { fake.violations.push(`沒帶對的認證 ${path}`); send(401, {}); return; }
      if (fake.hang.has(path) || fake.stuck?.(path, body)) return;
      if (fake.failAccounts.has(body.account_id as string)) { send(406, { code: 'NOT_ALLOWED' }); return; }
      if (path === '/api/v1/portfolio/profit_loss_detail' && cache?.path === 'closed' && fake.failDetails.has(cache.rows[body.detail_id as number]?.cond)) { send(500, {}); return; }
      const wrong = fake.fail.get(path);
      if (wrong && (wrong.times === undefined || wrong.times-- > 0)) {
        const message = `account 7654321 ${FAKE_PERSON.username} balance 1234567 ${wrong.code ?? ''}`;
        note(['7654321', FAKE_PERSON.username, '1234567']);
        send(wrong.status, { error: { code: wrong.code ?? 'A7654321', message }, code: wrong.code ?? 'A7654321', message, detail: message });
        return;
      }
      let value: unknown;
      try { value = fake.override?.(path, body) ?? reply(path, body, url.searchParams); } catch (status) { if (typeof status !== 'number') throw status; send(status, {}); return; }
      if (path !== '/api/v1/auth/usage' && path !== '/api/v1/data/contracts') note(value);
      if (path === '/api/v1/data/contracts') for (const c of (value as { contracts: Body[] }).contracts) sent.add(c.code as string);
      send(200, value);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.port = (server.address() as AddressInfo).port;
  for (const v of Object.values(FAKE_PERSON)) sent.add(v);
  return fake;
}
