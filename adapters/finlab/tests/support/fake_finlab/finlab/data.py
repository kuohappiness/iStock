import datetime

from finlab import misbehave, record, spec


class Column:
    def __init__(self, values):
        self._values = values

    def tolist(self):
        return [float("nan") if v is None else v for v in self._values]


class Table:
    def __init__(self, raw):
        self.index = [datetime.date.fromisoformat(d) for d in raw["days"]]
        self.columns = list(raw["columns"])
        self._values = raw["values"]

    def __getitem__(self, column):
        return Column(self._values[column])


class FileStorage:
    def __init__(self, path=None, use_cache=True):
        self.path = path


_requests = []


def set_storage(storage):
    import os
    names = ("FINLAB_REFRESH_TOKEN", "FINLAB_SESSION_ID", "FINLAB_API_KEY")
    record(storagePath=storage.path, finlabEnv={n: os.environ.get(n) for n in names})


def get(name, start=None):
    _requests.append([name, start])
    record(requests=_requests)
    misbehave()
    raw = spec()["tables"][name]
    if start:
        keep = [i for i, d in enumerate(raw["days"]) if d >= start]
        raw = {"days": [raw["days"][i] for i in keep], "columns": raw["columns"],
               "values": {c: [v[i] for i in keep] for c, v in raw["values"].items()}}
    return Table(raw)
