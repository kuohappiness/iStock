import json
import os
import webbrowser

from finlab import misbehave, record, spec

CREDENTIALS_DIR = os.path.expanduser("~/.finlab")


def browser_login():
    s = spec().get("login", {})
    webbrowser.open("https://login.example.invalid/cli?s=fake")
    record(home=os.path.expanduser("~"))
    misbehave()
    if not s.get("ok", True):
        return False
    os.makedirs(CREDENTIALS_DIR, exist_ok=True)
    with open(os.path.join(CREDENTIALS_DIR, "credentials.json"), "w", encoding="utf-8") as f:
        json.dump(s["session"], f)
    return True


def get_session():
    path = os.path.join(CREDENTIALS_DIR, "credentials.json")
    if not os.path.exists(path):
        return None
    with open(path, encoding="utf-8") as f:
        return json.load(f)
