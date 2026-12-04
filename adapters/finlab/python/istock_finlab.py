"""iStock 的 FinLab 子程序（docs/tasks/finlab-adapter.md 3.3、3.4）。

伺服器用鎖定版本的 Python 啟動這支程式，從標準輸入送一行 JSON（工作與憑證），這支程式把結果一則一行 JSON 寫到標準輸出。
- 憑證只從標準輸入進來，讀完才在自己的行程裡設成 FinLab 要的環境變數；三個都有時套件不寫硬碟。
- 一開始就把 sys.stdout 換成標準錯誤：套件自己印的東西（登入成功、進度條、警告）都進標準錯誤，伺服器不把它寫進 log。
- 出錯時只送錯誤的種類（auth、quota、network、package、other），不送訊息的原文（可能帶網址或憑證）。
- 只用 FinLab 的 data.get、data.set_storage、data.FileStorage 與登入的 auth.browser_login、auth.get_session。
"""

import datetime
import json
import math
import os
import sys

PRICE_TABLES = (
    ("open", "price:開盤價"),
    ("high", "price:最高價"),
    ("low", "price:最低價"),
    ("close", "price:收盤價"),
    ("volume", "price:成交股數"),
    ("turnover", "price:成交金額"),
)

# (表的前綴, 前一個有成交的交易日的收盤價, 參考價, kind)。表的日期就是事件那一天（除權息交易日、恢復買賣日）。
EVENT_TABLES = (
    ("dividend_tse", "除權息前收盤價", "除權息參考價", "dividend"),
    ("dividend_otc", "除權息前收盤價", "除權息參考價", "dividend"),
    ("capital_reduction_tse", "停止買賣前收盤價格", "恢復買賣參考價", "capitalReduction"),
    ("capital_reduction_otc", "最後交易之收盤價格", "減資恢復買賣開始日參考價格", "capitalReduction"),
)

ENV_NAMES = {"refreshToken": "FINLAB_REFRESH_TOKEN", "sessionId": "FINLAB_SESSION_ID", "apiKey": "FINLAB_API_KEY"}  # leak-ok: 環境變數的名稱，不是憑證
# 套件存登入結果時用的鍵（auth.get_session() 回的 dict）。
SESSION_KEYS = {"refreshToken": "refresh_token", "sessionId": "session_id", "apiKey": "api_key"}


def _missing(value):
    return value is None or value != value  # NaN 不等於自己


def _day(value):
    return value.strftime("%Y-%m-%d")


def _code(column):
    """事件表的欄位名稱是「代號 名稱」，價格表只有代號。"""
    return str(column).split(" ", 1)[0]


def classify(error):
    name = type(error).__name__.lower()
    module = (type(error).__module__ or "").lower()
    if "quota" in name:
        return "quota"
    if "auth" in name or "login" in name or "token" in name:
        return "auth"
    try:  # 套件自己的下載錯誤（SignedDownloadTimeout 之類）繼承 requests 的例外，模組卻是 finlab.exceptions
        import requests

        if isinstance(error, requests.RequestException):
            return "network"
    except ImportError:
        pass
    if isinstance(error, (ImportError, AttributeError, TypeError)) and not module.startswith("urllib"):
        return "package"
    if isinstance(error, (ConnectionError, TimeoutError)) or "urllib" in module or "requests" in module or "http" in name:
        return "network"
    return "other"


def _aligned(table, reference):
    """價格表的日期與代號要和收盤價那張一樣；不一樣時照收盤價那張排（套件的 DataFrame 有 reindex）。"""
    if list(table.index) == list(reference.index) and list(table.columns) == list(reference.columns):
        return table
    return table.reindex(index=reference.index, columns=reference.columns)


# 還原價反推事件（F5 找到的缺口）：FinLab 的事件表沒有 2011 年以前的減資、ETF 分割、變更面額，但它的還原價有算。
# 「還原價 ÷ 原始價」在相鄰兩個有成交的日子之間跳超過這麼多，就是那天有一個調整。
DERIVED_MIN_JUMP = 0.005
# 事件表同一檔在這幾天內有事件，就當成同一件事（表上的日子和還原價跳的日子可能差一兩天），不另外補。
DERIVED_NEAR_DAYS = 5
# 倍數幾乎一樣（差 1% 內）時放寬到這幾天：F5 看到上櫃減資表的日子和還原價跳的日子差 6～90 天（表上可能不是恢復買賣那天）。
DERIVED_SAME_FACTOR_DAYS = 120
DERIVED_SAME_FACTOR = 0.01


def _derived(code_days, ratios, closes):
    """一檔的反推事件：(那天, 前一個有成交的日子的收盤價, 參考價)。ratios、closes 只含有成交的日子。"""
    out = []
    for i in range(1, len(code_days)):
        before, after = ratios[i - 1], ratios[i]
        if before is None or after is None or before <= 0 or after <= 0:
            continue
        factor = before / after
        if abs(math.log(factor)) <= DERIVED_MIN_JUMP:
            continue
        prev_close = closes[i - 1]
        reference = round(prev_close * factor, 2)
        if reference > 0:
            out.append((code_days[i], prev_close, reference))
    return out


def sync(request, emit):
    from finlab import data

    data.set_storage(data.FileStorage(request["cacheDir"], use_cache=False))
    since = request.get("since")
    options = {"start": since} if since else {}
    tables = {}
    for key, name in PRICE_TABLES:
        tables[key] = data.get(name, **options)
    close = tables["close"]
    for key in tables:
        if key != "close":
            tables[key] = _aligned(tables[key], close)
    days = [_day(d) for d in close.index]
    adjusted = data.get("etl:adj_close") if request.get("check") else None
    if adjusted is not None:
        adjusted = _aligned(adjusted, close)

    bars = skipped = 0
    derived = {}
    for column in close.columns:
        values = {key: tables[key][column].tolist() for key in tables}
        out = {"type": "bars", "code": str(column), "days": [], "open": [], "high": [], "low": [], "close": [], "volume": [], "turnover": []}
        first = last = None
        for i, day in enumerate(days):
            if _missing(values["close"][i]):
                continue
            if any(_missing(values[key][i]) for key in ("open", "high", "low", "volume")):
                skipped += 1
                continue
            if first is None:
                first = i
            last = i
            out["days"].append(day)
            for key in ("open", "high", "low", "close", "volume"):
                out[key].append(values[key][i])
            turnover = values["turnover"][i]
            out["turnover"].append(None if _missing(turnover) else turnover)
        if not out["days"]:
            continue
        if adjusted is not None and out["days"]:
            adj_values = adjusted[column].tolist()
            index = {d: i for i, d in enumerate(days)}
            ratios = []
            for d, c in zip(out["days"], out["close"]):
                a = adj_values[index[d]]
                ratios.append(None if _missing(a) or not c else a / c)
            found = _derived(out["days"], ratios, out["close"])
            if found:
                derived[str(column)] = found
        if adjusted is not None and first is not None:
            # FinLab 的還原價是以最早那天為準往後調（2026-12-03 F5 看到大多數檔最早那天的還原價等於原始價），
            # 我們的是以最新那天為準往前調；兩邊都除以最後那天的比值，比的就只是中間事件累積的倍數，和以哪天為準無關。
            adj = adjusted[column].tolist()
            close_values = values["close"]
            if not _missing(adj[first]) and not _missing(adj[last]) and close_values[first] and close_values[last] and adj[last]:
                ratio = (adj[first] / close_values[first]) / (adj[last] / close_values[last])
                out["check"] = {"day": days[first], "ratio": ratio}
        bars += len(out["days"])
        emit(out)

    events = 0
    table_days = {}
    for prefix, prev_name, ref_name, kind in EVENT_TABLES:
        prev = data.get(f"{prefix}:{prev_name}")
        ref = _aligned(data.get(f"{prefix}:{ref_name}"), prev)
        event_days = [_day(d) for d in prev.index]
        for column in prev.columns:
            prev_values = prev[column].tolist()
            ref_values = ref[column].tolist()
            for i, day in enumerate(event_days):
                if _missing(prev_values[i]) or _missing(ref_values[i]):
                    continue
                if prev_values[i] > 0 and ref_values[i] > 0:
                    table_days.setdefault(_code(column), []).append((datetime.date.fromisoformat(day), ref_values[i] / prev_values[i]))
                if since and day < since:
                    continue
                emit({"type": "event", "code": _code(column), "day": day, "prevClose": prev_values[i], "referencePrice": ref_values[i], "kind": kind})
                events += 1
    # 反推的事件不寫 kind（只知道價格調了、不知道原因，核心格式草案 2.10）；事件表附近有的不補。
    derived_count = 0
    for code, found in derived.items():
        near = table_days.get(code, [])
        for day, prev_close, reference in found:
            d = datetime.date.fromisoformat(day)
            factor = reference / prev_close
            if any(abs((d - t).days) <= DERIVED_NEAR_DAYS or (abs((d - t).days) <= DERIVED_SAME_FACTOR_DAYS and abs(math.log(factor / f)) <= DERIVED_SAME_FACTOR) for t, f in near):
                continue
            emit({"type": "event", "code": code, "day": day, "prevClose": prev_close, "referencePrice": reference})
            events += 1
            derived_count += 1
    emit({"type": "done", "bars": bars, "events": events, "derived": derived_count, "skipped": skipped, "lastDay": days[-1] if days else None})


def login(request, emit):
    import webbrowser

    # 服務帳號打不開使用者的瀏覽器：登入網址交回伺服器，由使用者那邊的 istock-admin 打開。
    def capture(url, *args, **kwargs):
        emit({"type": "loginUrl", "url": url})
        return True

    webbrowser.open = capture
    from finlab import auth

    if not auth.browser_login():
        emit({"type": "error", "kind": "auth"})
        return
    session = auth.get_session() or {}
    values = {key: session.get(name) for key, name in SESSION_KEYS.items()}
    if not all(isinstance(v, str) and v for v in values.values()):
        emit({"type": "error", "kind": "package"})
        return
    emit({"type": "credentials", **values})


def main():
    out = sys.stdout
    sys.stdout = sys.stderr

    def emit(message):
        out.write(json.dumps(message, ensure_ascii=False, allow_nan=False) + "\n")
        out.flush()

    try:
        request = json.loads(sys.stdin.readline())
        if request.get("job") == "login":
            login(request, emit)
            return 0
        for key, env in ENV_NAMES.items():
            os.environ[env] = request["credentials"][key]
        request.pop("credentials", None)
        if request.get("job") == "sync":
            sync(request, emit)
            return 0
        emit({"type": "error", "kind": "other"})
        return 2
    except Exception as error:  # 只送種類，不送原文
        emit({"type": "error", "kind": classify(error)})
        return 1


if __name__ == "__main__":
    sys.exit(main())
