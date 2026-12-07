"""假的 finlab 套件（測試用）：照 FAKE_FINLAB_SPEC 指的 JSON 決定登入的結果，照 FAKE_FINLAB_RECORD 記下它看到的環境。

只做 istock_finlab.py 用到的那幾個函式（auth.browser_login、auth.get_session）。
"""
import json
import os
import sys
import time

# 套件自己印出來、或放進錯誤訊息的「憑證」（假的值）：不能出現在送回伺服器的訊息裡。
LEAKED = "leaked-fake-credential-0123456789"  # leak-ok: 測試用的假值


def spec():
    with open(os.environ["FAKE_FINLAB_SPEC"], encoding="utf-8") as f:
        return json.load(f)


def record(**values):
    path = os.environ.get("FAKE_FINLAB_RECORD")
    if not path:
        return
    old = {}
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            old = json.load(f)
    old.update(values)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(old, f)


def misbehave():
    """spec 的 misbehave：leak（把憑證印到標準輸出與標準錯誤）、quota、auth、network、hang、crash。"""
    what = spec().get("misbehave")
    if what == "leak":
        print("refresh token: " + LEAKED)
        sys.stderr.write("api key: " + LEAKED + "\n")
    elif what == "quota":
        from finlab.exceptions import QuotaExceededError
        raise QuotaExceededError("Daily download quota exceeded " + LEAKED)
    elif what == "auth":
        from finlab.exceptions import AuthError
        raise AuthError("token expired")
    elif what == "network":
        raise ConnectionError("connection reset " + LEAKED)
    elif what == "hang":
        time.sleep(3600)
    elif what == "crash":
        os._exit(3)
