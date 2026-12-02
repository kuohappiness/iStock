"""假的 finlab 套件（測試用）：照 FAKE_FINLAB_SPEC 指的 JSON 回寫死的表，照 FAKE_FINLAB_RECORD 記下它看到的環境。

只做 istock_finlab.py 用到的那幾個函式；表是很小的仿 DataFrame（index、columns、[欄].tolist()）。
"""
import json
import os
import sys
import time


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
        secret = os.environ.get("FINLAB_REFRESH_TOKEN", "")
        print("refresh token: " + secret)
        sys.stderr.write("api key: " + os.environ.get("FINLAB_API_KEY", "") + "\n")  # leak-ok: 測試用，印的是假的值
    elif what == "quota":
        from finlab.exceptions import QuotaExceededError
        raise QuotaExceededError("Daily download quota exceeded " + os.environ.get("FINLAB_API_KEY", ""))
    elif what == "auth":
        from finlab.exceptions import AuthError
        raise AuthError("token expired")
    elif what == "network":
        raise ConnectionError("connection reset " + os.environ.get("FINLAB_REFRESH_TOKEN", ""))
    elif what == "hang":
        time.sleep(3600)
    elif what == "crash":
        os._exit(3)
