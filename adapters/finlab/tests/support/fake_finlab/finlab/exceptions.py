class FinlabError(Exception):
    pass


class QuotaExceededError(FinlabError, RuntimeError):
    pass


class AuthError(FinlabError):
    pass
