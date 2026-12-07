"""iStock 的 FinLab 子程序（docs/tasks/finlab-adapter.md 3.3、3.4）。

伺服器用鎖定版本的 Python 啟動這支程式，從標準輸入送一行 JSON（工作），這支程式把結果一則一行 JSON 寫到標準輸出。
2026-12-07 起只剩登入（歷史日 K 改由交易所的資料與 K 棒資料模組提供）；之後的 FinLab 模組群在這裡加工作。
- 一開始就把 sys.stdout 換成標準錯誤：套件自己印的東西（登入成功、警告）都進標準錯誤，伺服器不把它寫進 log。
- 出錯時只送錯誤的種類（auth、quota、network、package、other），不送訊息的原文（可能帶網址或憑證）。
- 只用 FinLab 登入的 auth.browser_login、auth.get_session。
"""

import json
import sys

# 套件存登入結果時用的鍵（auth.get_session() 回的 dict）。
SESSION_KEYS = {"refreshToken": "refresh_token", "sessionId": "session_id", "apiKey": "api_key"}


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
        emit({"type": "error", "kind": "other"})
        return 2
    except Exception as error:  # 只送種類，不送原文
        emit({"type": "error", "kind": classify(error)})
        return 1


if __name__ == "__main__":
    sys.exit(main())
