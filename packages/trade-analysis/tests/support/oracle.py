"""交易分析的獨立核對程式：照 docs/tasks/trade-analysis.md 把同一批數字用最直接的方法再算一次，只用標準函式庫；所有代號都是虛構的。
用法：python3 oracle.py < 輸入.json > 輸出.json。做法：每一批（Lot）先算好每天的損益，再一層一層加總。
由沒看過 src/ 的人獨立寫的。改 src/ 時不要照抄過來：兩邊抄成一樣，算錯了也看不出來。輸出有哪些欄位，看最下面的 analyze。"""
import json
import math
import sys
from bisect import bisect_left, bisect_right
from collections import defaultdict
from datetime import date
from itertools import accumulate
from statistics import median

DEFAULTS = {'riskFree': 0.015, 'yearDays': 245, 'minEpisodes': 10, 'minDays': 60, 'dust': 0.01, 'creditDays': 120}
LIST_RATE = 0.001425   # 公定手續費率
FOREVER = 10 ** 9      # 還沒平倉的批，平倉日的索引用這個

class Lot:
    # 一批部位：open、close、base 是交易日的索引，quantity 是 base 那天的股數，金額都是整批的合計
    def __init__(self, account, instrument, kind, sign, opened, close, base, quantity):
        self.account, self.instrument, self.kind, self.sign = account, instrument, kind, sign
        self.open, self.close, self.base, self.quantity = opened, close, base, quantity
        self.bonus, self.trade, self.amount, self.broker_cost, self.proceeds = False, None, 0.0, 0.0, 0.0
        self.open_fee = self.open_tax = self.open_rebate = 0.0
        self.close_cost = self.close_fee = self.close_tax = self.close_rebate = self.interest = self.borrow = 0.0
        self.dividends, self.refunds, self.pnl, self.shares = {}, {}, [], []

# 兩個日子差幾天（日曆天）
def days_between(first, last):
    return (date.fromisoformat(last) - date.fromisoformat(first)).days

# 去掉不到 1 元（或 1 股）的零頭；先加一點點，免得 3300 被浮點數存成 3299.9999
def whole(x):
    return math.floor(x + 1e-8)

# 除法：分母是 0（或沒有答案）時沒有答案
def ratio(a, b):
    return a / b if b and a is not None else None

# 法定證交稅率：看商品、賣出日、是不是現股當沖（融資融券的當沖不適用減半）
def tax_rate(tax_class, day, cash_day_trade):
    if tax_class == 'stock':
        return 0.0015 if cash_day_trade and '2017-04-28' <= day <= '2027-12-31' else 0.003
    free_from = {'bondEtf': '2017-01-01', 'activeBondEtf': '2027-01-01'}.get(tax_class, '9999')
    return 0.0 if free_from <= day <= '2036-12-31' else 0.001

class Market:
    """行情與公司行動，都整理成照交易日排的陣列。"""
    # 每日收盤（沒成交沿用前一天，那天有公司行動就用參考價）、累計換發率、事件、大盤
    def __init__(self, data):
        self.days = data['days']
        self.index_of = {d: i for i, d in enumerate(self.days)}
        self.through = self.index_of[data['through']]
        self.bars = {k: {b['day']: b for b in v} for k, v in data['bars'].items()}
        self.events, self.close, self.factor = {k: {} for k in self.bars}, {}, {}
        for e in sorted(data['events'], key=lambda e: e['day']):
            self.events[e['instrument']][self.index_of[e['day']]] = e
        for k, bars in self.bars.items():
            closes, factors, last, f = [], [], None, 1.0
            for i, day in enumerate(self.days):
                e = self.events[k].get(i, {})
                last = bars[day]['close'] if day in bars else e.get('reference') or last
                f *= e.get('ratio') or 1.0
                closes.append(last)
                factors.append(f)
            self.close[k], self.factor[k] = closes, factors
        index = {x['day']: x['value'] for x in data['index']}
        self.index = [index[d] for d in self.days]

# 一批在第 i 天收盤的股數（換成那一天的股數，除以中間每一次的換發率）
def shares_at(market, lot, i):
    f = market.factor[lot.instrument]
    return lot.quantity * f[i] / f[lot.base]

# 認出券商的建立價格是哪一種（用買進那天的最高最低），填上真實的建立金額，與券商損益用的成本金額
def restore_amount(market, lot, price):
    lot.amount = lot.broker_cost = price * lot.quantity
    crossed = [e for i, e in market.events[lot.instrument].items() if e.get('ratio') and lot.open < i <= lot.base]
    if not crossed or price == 0:
        return
    converted = netted = price
    for e in reversed(crossed):
        converted *= e['ratio']                                 # 券商的是換發後的價格
        netted = netted * e['ratio'] + (e.get('refund') or 0)   # 換發後又扣掉退還股款的價格
    bar = market.bars[lot.instrument][market.days[lot.open]]
    fits = [p for p in (price, converted, netted) if bar['low'] - 0.01 <= p <= bar['high'] + 0.01]
    if not fits or max(fits) - min(fits) > 0.01:
        raise SystemExit('分不出價格是換發前還是換發後：%s %s' % (lot.instrument, market.days[lot.open]))
    lot.amount = fits[-1] * shares_at(market, lot, lot.open)
    if fits[-1] == price:   # 券商給的是換發前的價格
        lot.broker_cost = lot.amount

# 把輸入的平倉明細與庫存都變成 Lot；回傳（全部的批, 每一筆平倉的那幾批）
def build_lots(data, market):
    # 平倉的一批與庫存的一批，共同的欄位
    def new_lot(source, item, close, base):
        lot = Lot(source['account'], source['instrument'], source['kind'], 1 if source['direction'] == 'long' else -1,
                  market.index_of[item['openDay']], close, base, item['quantity'])
        lot.bonus, lot.trade = item['openPrice'] == 0, item.get('tradeId')
        lot.open_fee, lot.open_tax = item['fee'], item.get('tax') or 0
        lot.interest, lot.borrow = item.get('interest', 0), item.get('borrowFee', 0)
        restore_amount(market, lot, item['openPrice'])
        return lot
    sales = []
    for r in data['realized']:
        day = market.index_of[r['closeDay']]
        # 券商把先賣後買的現股當沖寫成先買後賣，那時平倉稅費倒推不出來（這份輸入只有這種會是空的）
        if r['closeCost'] is None:
            assert r['kind'] == 'cash' and all(item['openDay'] == r['closeDay'] for item in r['lots'])
            r = dict(r, direction='short')
        group = [new_lot(r, item, day, day) for item in r['lots']]
        # 平倉的稅費＝毛利 − 損益（扣掉含的除權息）− 建立時的費用 − 每一批自己的利息與借券費
        gross = sum(l.sign * (r['price'] * l.quantity - l.broker_cost) for l in group)
        included = sum(item['dividendInPnl'] for item in r['lots'])
        close_cost = gross - (r['pnl'] - included) - sum(l.open_fee + l.open_tax + l.interest + l.borrow for l in group)
        if r['closeCost'] is None:
            r['closeCost'] = close_cost
        tax = 0
        if r['direction'] == 'long':   # 賣出的合計先照法定稅率拆出稅（捨去到元），剩下的當手續費；融券買回沒有稅
            for same_day in (False, True):
                quantity = sum(l.quantity for l in group if (l.open == day and not l.bonus) == same_day)   # 配股進帳當天就賣的不是當沖
                rate = tax_rate(data['taxClass'][r['instrument']], r['closeDay'], same_day and r['kind'] == 'cash')
                tax += whole(r['price'] * quantity * rate)
        for l in group:   # 照股數分給每一批
            share = l.quantity / r['quantity']
            l.proceeds, l.close_cost = r['price'] * l.quantity, close_cost * share + l.interest + l.borrow
            l.close_tax, l.close_fee = tax * share, (r['closeCost'] - tax) * share
        sales.append(group)
    held = [new_lot(o, o, FOREVER, market.index_of[o['asOf']]) for o in data['openLots']]
    return [l for group in sales for l in group] + held, sales

# 某一天某個帳戶適用的手續費折扣：起算日不晚於那天的最後一份；沒有就是 None
def plan_for(plans, account, day):
    return max((p for p in plans if p['account'] == account and p['from'] <= day), key=lambda p: p['from'], default=None)

# 券商給的手續費打過折沒有；自動判斷只看公定費率算出來 50 元以上的買進，和照公定、照折扣算出來的比，中位數差 5% 以內就是那一種
def fee_basis(plan, buys):
    if plan['basis'] != 'auto':
        return plan['basis']
    large = [(amount, fee) for p, amount, fee in buys if p is plan and amount * LIST_RATE >= 50]
    for basis, discount in (('net', plan['discount']), ('list', 1)):
        if large and abs(median(fee / whole(amount * LIST_RATE * discount) for amount, fee in large) - 1) <= 0.05:
            return basis
    return 'unknown'

# 折讓：同一筆委託的手續費合起來，打折後不低於最低手續費，差額算在成交當天，再照手續費分回每一批
def apply_rebates(data, market, lots, sales):
    plans, opens = data.get('feePlans') or [], defaultdict(list)
    for l in lots:
        if not l.bonus:
            opens[l.account, l.instrument, l.kind, l.open, l.trade or id(l)].append(l)
    orders = [(plan_for(plans, g[0].account, market.days[g[0].open]), g, sum(l.amount for l in g), sum(l.open_fee for l in g))
              for g in opens.values()]
    basis = {id(p): fee_basis(p, [(o[0], o[2], o[3]) for o in orders if o[1][0].sign > 0]) for p in plans}
    # 打折後的手續費照成交金額重算、去尾數到元，不低於最低手續費
    def paid(plan, amount):
        return max(plan['minFee'], whole(amount * LIST_RATE * plan['discount']))
    for plan, group, amount, fee in orders:
        if plan and basis[id(plan)] == 'list' and fee > 0:
            for l in group:
                l.open_rebate = max(0.0, fee - paid(plan, amount)) * l.open_fee / fee
    for group in sales:
        plan, fee = plan_for(plans, group[0].account, market.days[group[0].close]), sum(l.close_fee for l in group)
        expected = sum(l.proceeds for l in group) * LIST_RATE
        # 賣出拆出來的手續費和該有的差超過一成（或 2 元）就是對不起來，不套；小額的最低 20 元是正常的
        odd = min(abs(fee - expected), abs(fee - max(20, expected))) > max(2, expected * 0.1)
        if plan and basis[id(plan)] == 'list' and fee > 0 and not odd:
            for l in group:
                l.close_rebate = max(0.0, fee - paid(plan, sum(x.proceeds for x in group))) * l.close_fee / fee

# 除權：0 元的批改成從除權那天起就抱著；還沒進帳戶的，補一批「應收」的
def credit_bonus(market, lots, credit_days):
    groups = defaultdict(list)
    for l in lots:
        if l.sign > 0:
            groups[l.account, l.instrument].append(l)
    for (account, instrument), mine in groups.items():
        for i, e in market.events[instrument].items():
            expected = sum(shares_at(market, l, i - 1) for l in mine if l.open < i <= l.close) * (e.get('stock') or 0)
            if expected < 1:
                continue
            arrived = [l for l in mine if l.bonus and l.open >= i and days_between(e['day'], market.days[l.open]) <= credit_days]
            if not arrived:   # 應收的股數捨去到整股
                arrived = [Lot(account, instrument, 'cash', 1, i, FOREVER, i, whole(expected))]
                arrived[0].bonus = True
                lots += arrived
                mine += arrived
            if abs(sum(shares_at(market, l, l.open) for l in arrived) - expected) >= 2:
                raise SystemExit('配股的股數對不上：%s %s' % (instrument, e['day']))
            for l in arrived:
                l.open = i

# 現金股利與退還的股款：前一天收盤的股數 × 每股金額，一個帳戶一檔一次捨去到元，再照股數分給每一批
def pay_cash(data, market, lots):
    received = {(r['account'], r['instrument'], r['day']): r['amount'] for r in data.get('received') or []}
    holders = defaultdict(list)
    for l in lots:
        for i, e in market.events[l.instrument].items():
            if l.sign > 0 and l.open < i <= min(l.close, market.through):
                holders[l.account, l.instrument, i].append((l, shares_at(market, l, i - 1)))
    for (account, instrument, i), group in holders.items():
        e, total = market.events[instrument][i], sum(q for _, q in group)
        cash = received.get((account, instrument, e['day']), whole(total * (e.get('cash') or 0)))
        refund = whole(total * (e.get('refund') or 0))
        for l, q in group:
            l.dividends[i], l.refunds[i] = cash * q / total, refund * q / total

# 建立時的費用（手續費＋先賣的證交稅，扣掉折讓）
def open_cost(lot):
    return lot.open_fee + lot.open_tax - lot.open_rebate

# 平倉時的費用（手續費、稅、利息、借券費，扣掉折讓）；還沒平倉是 0
def close_cost(lot):
    return lot.close_cost - lot.close_rebate

# 一批的每天損益：今天市值 − 昨天市值 − 買進 ＋ 賣出 ＋ 股利與退還股款 − 費用；融券的市值取負
def fill_daily(market, lot):
    before = 0.0
    for i in range(lot.open, min(lot.close, market.through) + 1):
        shares = shares_at(market, lot, i) if i < lot.close else 0.0
        value = lot.sign * market.close[lot.instrument][i] * shares
        gain = value - before + lot.dividends.get(i, 0) + lot.refunds.get(i, 0)
        if i == lot.open:
            gain -= lot.sign * lot.amount + open_cost(lot)
        if i == lot.close:
            gain += lot.sign * lot.proceeds - close_cost(lot)
        lot.shares.append(shares)
        lot.pnl.append(gain)
        before = value

# 一批在第 i 天收盤的未實現：收盤價 × 股數 − 建立的金額 − 建立的費用（融券反過來）；那天沒抱著是 0
def unrealized(market, lot, i):
    if not lot.open <= i < lot.close:
        return 0.0
    return lot.sign * (market.close[lot.instrument][i] * shares_at(market, lot, i) - lot.amount) - open_cost(lot)

# 把一群批的每日數字加總成一條一條的陣列；long_、value、buys、sells、buy_costs、sell_costs 只算買進的部位
def daily_totals(market, lots):
    t = defaultdict(lambda: [0.0] * (market.through + 1))
    for l in lots:
        long, close = l.sign > 0, market.close[l.instrument]
        for k, gain in enumerate(l.pnl):
            i = l.open + k
            t['pnl'][i] += gain
            t['active'][i] += 1
            t['long_active'][i] += 1 if long else 0
            t['long_pnl'][i] += gain if long else 0
            t['value'][i] += close[i] * l.shares[k] if long else 0
        for name, cash_by_day in (('dividends', l.dividends), ('refunds', l.refunds)):
            for i, cash in cash_by_day.items():
                t[name][i] += cash
        flows = [(l.open, 'fee', l.open_fee - l.open_rebate), (l.open, 'tax', l.open_tax),
                 (l.close, 'fee', l.close_fee - l.close_rebate), (l.close, 'tax', l.close_tax),
                 (l.close, 'interest', l.interest), (l.close, 'borrow', l.borrow)]
        if long:
            flows += [(l.open, 'buys', l.amount), (l.open, 'buy_costs', open_cost(l)),
                      (l.close, 'sells', l.proceeds), (l.close, 'sell_costs', close_cost(l))]
        for i, name, x in flows:
            t[name][min(i, market.through)] += x if i <= market.through else 0
    return t

# 把同一個帳戶、同一檔、同一個方向的批切成一段一段；回傳（結束的段，零頭）
def split_episodes(market, lots, dust):
    groups, episodes, dusts = defaultdict(list), [], []
    for l in lots:
        groups[l.account, l.instrument, l.sign, l.open if l.open == l.close else -1].append(l)
    for (_, instrument, _, day), group in groups.items():
        held, done, start, peak = [], [], None, 0.0
        if day >= 0:   # 當沖一天一檔自成一段
            episodes.append(make_episode(market, group, day, day, True))
        for i in range(min(l.open for l in group), market.through + 1) if day < 0 else ():
            today = [l for l in group if l.open == i]
            if not held and not today:
                continue
            if start is None:
                start, peak, done = i, 0.0, []
            sold = [l for l in held if l.close == i]
            held = [l for l in held if l.close != i] + today
            done += sold
            value = market.close[instrument][i] * sum(l.shares[i - l.open] for l in held)
            peak = max(peak, value)
            is_dust = held and sold and all(l.bonus for l in today) and value < dust * peak
            if held and not is_dust:
                continue
            # 零頭的那幾批整批（從買進起）都移出這一段，另外列；這一段從留下來的第一批算起
            episodes.append(make_episode(market, done, min(l.open for l in done), i, False))
            if is_dust:
                dusts.append((i, held))
            held, start = [], None
    return episodes, dusts

# 一段的數字：損益、投入最多時的成本、每天收盤的累計損益、最多賺賠、有沒有向下攤平、加減碼
def make_episode(market, lots, start, end, day_trade):
    gains, invested, value = ([0.0] * (end - start + 1) for _ in range(3))
    for l in lots:
        for k, gain in enumerate(l.pnl):
            i = l.open + k
            gains[i - start] += gain
            if i < l.close or day_trade:   # 投入含扣掉折讓的費用；融券是先賣的金額加費用
                invested[i - start] += l.amount + open_cost(l)
                value[i - start] += market.close[l.instrument][i] * l.shares[k]
    cumulative, invested_to = list(accumulate(gains)), list(accumulate(invested, max))
    running, most = cumulative[-1], invested_to[-1]
    trips = [] if day_trade else round_trips(market, lots, start, end)
    mfe = max(0.0, max(cumulative))
    row = {'account': lots[0].account, 'instrument': lots[0].instrument, 'direction': 'long' if lots[0].sign > 0 else 'short',
           'dayTrade': day_trade, 'open': market.days[start], 'close': market.days[end], 'pnl': running, 'invested': most,
           'rate': ratio(running, most), 'mfe': mfe, 'mae': min(0.0, min(cumulative)), 'giveback': mfe - running,
           'averagedDown': not day_trade and averaged_down(market, lots, start), 'trips': len(trips), 'tripPnl': sum(trips)}
    return {'row': row, 'trips': trips, 'end': end, 'lots': lots, 'cumulative': cumulative, 'invested_to': invested_to, 'value': value}

# 向下攤平：某個加碼日的買進均價，低於加碼前手上的平均價格（融券是高於）；手上的價格先扣掉已經退還的股款
def averaged_down(market, lots, start):
    for i in sorted({l.open for l in lots if l.open > start and not l.bonus}):
        bought = [l for l in lots if l.open == i and not l.bonus]
        before = [l for l in lots if l.open < i < l.close or (l.bonus and l.open == i)]   # 當天賣掉的先扣掉
        if not before:
            continue
        new_price = sum(l.amount for l in bought) / sum(shares_at(market, l, i) for l in bought)
        money = sum(l.amount - sum(cash for day, cash in l.refunds.items() if day <= i) for l in before)
        old_price = money / sum(shares_at(market, l, i) for l in before)
        if (old_price - new_price) * lots[0].sign > 1e-9:
            return True
    return False

# 從一疊 [(股數, 價格)]（最近的在最後）拿走 quantity 股，回傳（拿到的, 還差幾股）
def take(stack, quantity):
    taken = []
    while stack and quantity > 1e-6:
        have, price = stack.pop()
        used = min(have, quantity)
        taken.append((used, price))
        quantity -= used
        if have - used > 1e-6:
            stack.append((have - used, price))
    return taken, quantity

# 中途加減碼：一天一天先賣再買；賣加碼的那天算 1 次、買回底倉的那天算 1 次，回傳每一次的損益
def round_trips(market, lots, start, end):
    sign, factor, events = lots[0].sign, market.factor[lots[0].instrument], market.events[lots[0].instrument]

    # 一天的成交合成一筆（最後的股數, 含費用的均價）；價格先扣掉之後每股會退還的錢，才能和減資後的比
    def merge(group, i, money):
        quantity = sum(l.quantity * factor[end] / factor[l.base] for l in group)
        for day, e in events.items():
            if i < day <= end and e.get('refund'):
                money -= e['refund'] * quantity * factor[day - 1] / factor[end]
        return quantity, money / quantity
    added, repay, trips = [], [], []   # added：加碼的；repay：從底倉賣掉、等著買回的
    for i in sorted({l.open for l in lots} | {l.close for l in lots}):
        sold = [l for l in lots if l.close == i]
        bought = [l for l in lots if l.open == i and not l.bonus]
        if i == start:
            continue                            # 第一天買的是底倉
        if i == end and not bought:
            break                               # 整段賣光、沒有當天買回的那一次不算
        if sold:
            quantity, price = merge(sold, i, sum(l.proceeds - sign * close_cost(l) for l in sold))
            matched, rest = take(added, quantity)
            trips += [sum(sign * (price - cost) * q for q, cost in matched)] if matched else []
            if rest > 1e-6:
                repay.append((rest, price))
        if bought:
            quantity, price = merge(bought, i, sum(l.amount + sign * open_cost(l) for l in bought))
            matched, rest = take(repay, quantity)
            trips += [sum(sign * (sale - price) * q for q, sale in matched)] if matched else []   # 同一天又賣加碼又買回底倉的算 2 次
            if rest > 1e-6:
                added.append((rest, price))
    return trips

# 解 XIRR：flows 是 [(日曆天, 金額)]；從很負掃到很正，每個變號的地方用二分法解，取離 0 最近的；沒有是 None
def xirr(flows):
    flows = [(t / 365, c) for t, c in flows if c]
    if not flows or flows[-1][0] == 0:
        return None

    # 用 x＝ln(1＋年報酬率) 折現的合計
    def present(x):
        return sum(c * math.exp(-x * t) for t, c in flows)
    limit = min(12.0, 600 / flows[-1][0])
    grid = [limit * (k - 240) / 240 for k in range(481)]
    values, roots = [present(x) for x in grid], []
    for k in range(480):
        low, high = grid[k], grid[k + 1]
        if (values[k] > 0) == (values[k + 1] > 0):
            continue
        for _ in range(80):
            middle = (low + high) / 2
            if (present(middle) > 0) == (values[k] > 0):
                low = middle
            else:
                high = middle
        roots.append(math.expm1(low))
    return min(roots, key=abs, default=None)

# 兩條 XIRR：自己的，和同一天用同樣金額買大盤的（賣出時賣同樣比例，先買再賣）；只算買進的部位
def both_xirr(market, t, a, b):
    start = max(a - 1, 0)
    opening = t['value'][a - 1] if a > 0 else 0.0
    own, other, units = [(0, -opening)], [(0, -opening)], opening / market.index[start]
    for i in range(a, b + 1):
        when = days_between(market.days[start], market.days[i])
        paid, sold = t['buys'][i] + t['buy_costs'][i], t['sells'][i]
        own.append((when, sold - t['sell_costs'][i] - paid + t['dividends'][i] + t['refunds'][i]))
        units += paid / market.index[i]
        leaving = units * sold / (sold + t['value'][i]) if sold else 0.0
        units -= leaving
        other.append((when, leaving * market.index[i] - paid))
    own.append((when, t['value'][b]))
    other.append((when, units * market.index[b]))
    return xirr(own), xirr(other)

# 回撤：累計的線（起點也算高點）每次掉下來的 [深度, 從高點到回到高點幾個交易日]，還沒回來的算到期末
def drawdowns(curve):
    line, result, peak, depth = [1.0] + [1 + r for r in curve], [], 0, 0.0
    for k in range(1, len(line)):
        depth = max(depth, 1 - line[k] / line[peak])
        if line[k] >= line[peak] or k == len(line) - 1:
            if depth > 0:
                result.append([depth, k - peak])
            peak, depth = k, 0.0
    return result

# 報酬率與風險：回傳（每日的線, 報酬率, 回撤, 每個月, 第一天有部位的索引）
def returns_block(market, t, a, b, options):
    # 曲線從第一天有部位的那天起（含融券、當沖）；報酬率從第一天有買進的部位起，之前的寫 None
    shown = next((i for i in range(a, b + 1) if t['active'][i]), b + 1)
    start = next((i for i in range(a, b + 1) if t['long_active'][i]), b + 1)
    span, own, bench, months, held = range(shown, b + 1), [], [], {}, 0
    lines = {'days': [market.days[i] for i in span], 'own': [], 'market': [],
             'pnl': [t['pnl'][i] for i in span], 'value': [t['value'][i] for i in span]}
    x = y = 1.0
    for i in span:   # 每天＝那天的損益 ÷（昨天收盤的市值 ＋ 今天買進的金額，不含費用）
        row = months.setdefault(market.days[i][:7], [0.0, 1.0, 1.0, 0.0, False] + [0.0] * 5 + [0])
        row[0] += t['pnl'][i]
        for k, name in enumerate(('fee', 'tax', 'buys', 'sells', 'value')):
            row[5 + k] += t[name][i]
        row[10] += 1 if i >= start else 0
        row[3] += t['fee'][i] + t['tax'][i] + t['interest'][i] + t['borrow'][i]
        if i < start:
            lines['own'].append(None)
            lines['market'].append(None)
            continue
        base = (t['value'][i - 1] if i > 0 else 0.0) + t['buys'][i]
        held += 1 if t['value'][i] > 0 or (i > 0 and t['value'][i - 1] > 0) else 0
        own.append(t['long_pnl'][i] / base if base > 0 else 0.0)
        bench.append(market.index[i] / market.index[i - 1] - 1 if i > 0 else 0.0)
        x, y = x * (1 + own[-1]), y * (1 + bench[-1])
        lines['own'].append(x - 1)
        lines['market'].append(y - 1)
        row[1] *= 1 + own[-1]
        row[2] *= 1 + bench[-1]
        row[4] = True
    n, year = len(own), options['yearDays']
    r = dict.fromkeys(('total', 'year', 'market', 'excess', 'volatility', 'sharpe', 'sortino', 'beta', 'xirr', 'marketXirr'))
    r['total'], r['market'], r['excess'] = (x - 1, y - 1, x - y) if n else (None, None, None)
    if held >= options['minDays']:   # XIRR 看抱過夜的天數，只有當沖的不寫
        r['xirr'], r['marketXirr'] = both_xirr(market, t, a, b)
    if n >= options['minDays']:   # 不到 60 天時 Beta 也不寫
        mean, bench_mean = sum(own) / n, sum(bench) / n
        r['year'] = x ** (year / n) - 1 if x > 0 else None
        r['volatility'] = math.sqrt(sum((v - mean) ** 2 for v in own) / (n - 1) * year)
        r['sharpe'] = ratio(mean * year - options['riskFree'], r['volatility'])
        r['sortino'] = ratio(mean * year - options['riskFree'], math.sqrt(sum(v * v for v in own if v < 0) / n * year))
        r['beta'] = ratio(sum((v - mean) * (m - bench_mean) for v, m in zip(own, bench)), sum((m - bench_mean) ** 2 for m in bench))
    falls = sorted(drawdowns([v for v in lines['own'] if v is not None]), key=lambda f: -f[0])
    drawdown = {'max': falls[0][0] if falls else 0.0 if n else None, 'longest': max((k for _, k in falls), default=0), 'top': falls[:3]}
    return lines, r, drawdown, [[m, v[0], v[1] - 1 if v[4] else None, v[2] - 1 if v[4] else None, v[3], v[5], v[6], ratio(min(v[7], v[8]) * v[10], v[9])] for m, v in months.items()], start

# 期間的損益：從每一批的已實現＋未實現變動＋股利＋退還股款加起來（不經過每天的損益，才能互相核對）
def totals_block(market, lots, realized, a, b):
    t = dict.fromkeys(('pnl', 'realized', 'unrealized', 'dividends', 'refunds', 'brokerRealized', 'rebates'), 0.0)
    for l in lots:
        if a <= l.close <= b:   # 賣出 − 真正的建立金額 − 兩邊費用，就是券商的損益 − 含的除權息 − 含的退還股款 ＋ 折讓
            t['realized'] += l.sign * (l.proceeds - l.amount) - open_cost(l) - close_cost(l)
            t['rebates'] += l.close_rebate
        t['rebates'] += l.open_rebate if a <= l.open <= b else 0   # rebates 照成交日算，不是照平倉日
        t['unrealized'] += unrealized(market, l, b) - unrealized(market, l, a - 1)
        t['dividends'] += sum(cash for i, cash in l.dividends.items() if a <= i <= b)
        t['refunds'] += sum(cash for i, cash in l.refunds.items() if a <= i <= b)
    t['brokerRealized'] = sum((r['pnl'] for r in realized if a <= market.index_of[r['closeDay']] <= b), 0.0)
    t['pnl'] = t['realized'] + t['unrealized'] + t['dividends'] + t['refunds']
    return t

# 成本：期間裡的各種費用、佔毛利多少、平均每段、漲多少打平、週轉率
def costs_block(t, totals, episodes, a, b, start, options):
    c = {'fee': sum(t['fee'][a:b + 1]), 'tax': sum(t['tax'][a:b + 1]),
         'interest': sum(t['interest'][a:b + 1]), 'borrowFee': sum(t['borrow'][a:b + 1])}
    c['total'] = sum(c.values())
    c['priceGain'] = totals['pnl'] - totals['dividends'] + c['total']
    gross = totals['pnl'] + c['total']
    c['ofGross'] = c['total'] / gross if gross > 0 else None
    lots = [l for e in episodes for l in e['lots']]
    spent = sum(open_cost(l) + close_cost(l) for l in lots)
    c['perEpisode'], c['breakEven'] = ratio(spent, len(episodes)), ratio(spent, sum(l.amount for l in lots))
    n = b + 1 - start   # 週轉率只算買進的部位；平均市值從第一天有買進的部位那天起
    traded = min(sum(t['buys'][a:b + 1]), sum(t['sells'][a:b + 1]))
    c['turnover'] = ratio(traded * n, sum(t['value'][start:b + 1]))
    c['turnoverYear'] = ratio(traded * options['yearDays'], sum(t['value'][start:b + 1])) if n >= options['minDays'] else None
    return c

# 勝率、盈虧比、獲利因子、期望值；勝負看四捨五入到分的損益，不到 10 段的不寫
def stats_block(rows, options):
    wins = [r['pnl'] for r in rows if round(r['pnl'], 2) > 0]
    losses = [-r['pnl'] for r in rows if round(r['pnl'], 2) < 0]
    s = {'count': len(rows), 'wins': len(wins), 'losses': len(losses), 'largestLoss': max(losses, default=None),
         'largestLossRate': max((-r['rate'] for r in rows if round(r['pnl'], 2) < 0), default=None)}
    names = ('winRate', 'averageWin', 'averageLoss', 'payoff', 'profitFactor', 'expectancy', 'expectancyRate')
    if len(rows) < options['minEpisodes']:
        return dict(s, **dict.fromkeys(names))
    win, loss = ratio(sum(wins), len(wins)), ratio(sum(losses), len(losses))
    rate = sum(r['rate'] or 0 for r in rows) / len(rows)   # 期望值的比例是每一段報酬率的平均
    answers = (len(wins) / len(rows), win, loss, ratio(win, loss), ratio(sum(wins) or None, sum(losses)),
               sum(r['pnl'] for r in rows) / len(rows), rate)
    return dict(s, **dict(zip(names, answers)))

# 加減碼的合計：和一段一樣的勝率、盈虧比、獲利因子與期望值
def trip_stats(gains, options):
    s = stats_block([{'pnl': p, 'rate': 0} for p in gains], options)
    return [s[k] for k in ('winRate', 'payoff', 'profitFactor', 'expectancy')]

# 每一檔賣出的金額、兩邊的費用；最後一個是全部的成交金額
def stock_block(lots, a, b):
    table, traded = {}, 0.0
    for l in lots:
        row = table.setdefault(l.instrument, [0.0, 0.0])
        for day, money, cost, sells in ((l.open, l.amount, open_cost(l), l.sign < 0), (l.close, l.proceeds, close_cost(l), l.sign > 0)):
            if a <= day <= b:
                traded += money
                row[1] += cost
                row[0] += money if sells else 0
    return [table, traded]

# 每天最大的三檔佔買進部位的比例
def top_three(market, lots, days):
    result = []
    for day in days:
        i, held = market.index_of[day], defaultdict(float)
        for l in lots:
            if l.sign > 0 and l.open <= i < l.close:
                held[l.instrument] += shares_at(market, l, i) * market.close[l.instrument][i]
        whole = sum(held.values())
        result.append(sum(sorted(held.values())[-3:]) / whole if whole else 0.0)
    return result

# 賣光之後 60 個交易日以內每一天的含息漲跌與大盤：每一段的第 1、20 天、最後一天，和有幾天
def after_paths(market, lines, episodes):
    result = []
    for e in episodes:
        line, i = lines[e['row']['instrument']], e['end']
        if e['row']['direction'] != 'long':
            continue
        n = min(60, market.through - i)
        result.append([e['row']['account'], e['row']['instrument'], e['row']['close'], e['row']['open'], e['row']['dayTrade'], n]
                      + [x[i + min(k, n)] / x[i] - 1 for x in (line, market.index) for k in (1, 20, 60)])
    return sorted(result)

# 停損試算：累計損益 ÷ 到那天為止投入最多時的成本，第一次到負的 limit 就用那天收盤價全賣（最後一天不看）
def stop_loss(episodes, limit, options):
    stopped, results, moved = 0, [], []
    for e in episodes:
        result = e['row']['pnl']
        for total, invested, value in list(zip(e['cumulative'], e['invested_to'], e['value']))[:-1]:
            if total <= -limit * invested:
                rate = sum(close_cost(l) for l in e['lots']) / sum(l.proceeds for l in e['lots'])
                result, stopped = total - rate * value, stopped + 1
                moved.append((round(result, 2), round(e['row']['pnl'], 2)))
                break
        results.append(result)
    wins = sum(1 for r in results if round(r, 2) > 0)
    return {'stopped': stopped, 'better': sum(new > old for new, old in moved), 'worse': sum(new < old for new, old in moved),
            'recovered': sum(old > 0 for _, old in moved), 'pnl': sum(results), 'winRate': wins / len(results) if len(results) >= options['minEpisodes'] else None}

# 每一檔的含息累計（每天的含息漲跌乘起來），給賣出後走勢用
def total_return_lines(market):
    lines = {}
    for instrument, close in market.close.items():
        line = [1.0]
        for i in range(1, len(close)):
            e = market.events[instrument].get(i, {})
            shares, cash = (e.get('ratio') or 1) + (e.get('stock') or 0), (e.get('cash') or 0) + (e.get('refund') or 0)
            line.append(line[-1] * (close[i] * shares + cash) / close[i - 1] if close[i - 1] else 1.0)
        lines[instrument] = line
    return lines

# 賣出後走勢：買進的那些段（含當沖）賣光後 5、10、20、60 個交易日的平均漲跌，和比大盤多多少
def after_sales(market, lines, episodes):
    table = []
    for n in (5, 10, 20, 60):   # 只看買進的段；看得到 through 為止的行情，不停在期間的 to
        ends = [(lines[e['row']['instrument']], e['end']) for e in episodes
                if e['row']['direction'] == 'long' and e['end'] + n <= market.through]
        own = [line[i + n] / line[i] - 1 for line, i in ends]
        bench = [market.index[i + n] / market.index[i] - 1 for _, i in ends]
        table.append([n, len(own), ratio(sum(own), len(own)), ratio(sum(own) - sum(bench), len(own)), ratio(sum(1 for v in own if v > 1e-9), len(own))])
    return table

# 長期持有的一檔：從頭到第 b 天的股數、成本、市值、股利、損益與成本殖利率；只算買進的部位
def long_term(market, instrument, lots, b):
    mine = [l for l in lots if l.instrument == instrument and l.sign > 0 and l.open <= b]
    invested, held, factor = [0.0] * (b + 1), [l for l in mine if l.close > b], market.factor[instrument]
    for l in mine:
        for i in range(l.open, min(l.close, b + 1)):
            invested[i] += l.amount + open_cost(l)
    quantity, cost = sum(shares_at(market, l, b) for l in held), invested[b]
    pnl = sum(sum(l.pnl[:b - l.open + 1]) for l in mine)
    per_share = sum((e.get('cash') or 0) * factor[i - 1] / factor[b]
                    for i, e in market.events[instrument].items() if i <= b and days_between(e['day'], market.days[b]) < 365)
    return {'instrument': instrument, 'quantity': quantity, 'cost': cost, 'value': quantity * market.close[instrument][b],
            'averageCost': ratio(cost, quantity), 'dividends': sum(c for l in mine for i, c in l.dividends.items() if i <= b),
            'pnl': pnl, 'rate': ratio(pnl, max(invested)), 'yieldOnCost': ratio(per_share * quantity, cost)}

# 零頭：期間裡還在的有幾份，和那幾批在這段期間的損益
def dust_block(dusts, a, b):
    here = [held for day, held in dusts if day <= b and max(l.close for l in held) >= a]
    return {'count': len(here), 'pnl': sum(sum(l.pnl[max(a - l.open, 0):max(b - l.open + 1, 0)]) for held in here for l in held)}

# 主程式：整理輸入、算好每一批的每日損益，再算每一個期間
def analyze(request):
    data, limit, output = request['input'], request.get('limit') or 0.1, []
    options, market = dict(DEFAULTS, **(data.get('options') or {})), Market(data)
    mark_of = {k: (data.get('marks') or {}).get(k, 'trade') for k in market.bars}
    lots, sales = build_lots(data, market)
    apply_rebates(data, market, lots, sales)
    credit_bonus(market, lots, options['creditDays'])
    pay_cash(data, market, lots)
    lots = [l for l in lots if l.open <= market.through]
    for l in lots:
        fill_daily(market, l)
    kinds = {mark: [l for l in lots if mark_of[l.instrument] == mark] for mark in ('long', 'trade')}
    daily = {mark: daily_totals(market, group) for mark, group in kinds.items()}
    episodes, dusts = split_episodes(market, lots, options['dust'])
    lines = total_return_lines(market)
    for period in request.get('periods') or [{}]:
        a = bisect_left(market.days, period.get('from') or market.days[0])
        b = min(bisect_right(market.days, period.get('to') or market.days[-1]) - 1, market.through)
        selection = period.get('selection') or 'all'
        chosen = ('long', 'trade') if selection == 'all' else (selection,)
        t = defaultdict(lambda: [0.0] * (market.through + 1))
        for name in set(daily['long']) | set(daily['trade']):
            t[name] = [sum(x) for x in zip(*(daily[mark][name] for mark in chosen))]
        realized = [r for r in data['realized'] if mark_of[r['instrument']] in chosen]
        totals = totals_block(market, [l for mark in chosen for l in kinds[mark]], realized, a, b)
        if abs(sum(t['pnl'][a:b + 1]) - totals['pnl']) > 0.01:
            raise SystemExit('每天的損益加起來和總損益對不起來：%r %r' % (sum(t['pnl'][a:b + 1]), totals['pnl']))
        curve, returns, drawdown, months, start = returns_block(market, t, a, b, options)
        ended = [e for e in episodes if a <= e['end'] <= b]
        trades = [e for e in ended if mark_of[e['row']['instrument']] == 'trade']
        # 平均每段成本跟著 selection 選的那幾檔，不是只看標記「交易」的
        costs = costs_block(t, totals, [e for e in ended if mark_of[e['row']['instrument']] in chosen], a, b, start, options)
        keys = ('open', 'close', 'account', 'instrument', 'direction', 'dayTrade', 'pnl')
        output.append({
            'from': market.days[a], 'to': market.days[b], 'totals': totals, 'curve': curve, 'returns': returns,
            'drawdown': drawdown, 'months': months, 'costs': costs,
            'episodes': sorted((e['row'] for e in trades), key=lambda r: [r[k] for k in keys]),
            'stats': stats_block([e['row'] for e in trades], options),
            'trips': trip_stats([p for e in trades for p in e['trips']], options),
            'stocks': stock_block([l for mark in chosen for l in kinds[mark]], a, b),
            'top3': top_three(market, [l for mark in chosen for l in kinds[mark]], curve['days']),
            'afterPaths': after_paths(market, lines, trades),
            'dust': dust_block([d for d in dusts if mark_of[d[1][0].instrument] == 'trade'], a, b),
            'stopLoss': stop_loss(trades, limit, options), 'afterSales': after_sales(market, lines, trades),
            'longTerm': [long_term(market, k, lots, b) for k in sorted(mark_of) if mark_of[k] == 'long']})
    return output

if __name__ == '__main__':
    json.dump(analyze(json.load(sys.stdin)), sys.stdout, allow_nan=False, ensure_ascii=False)
