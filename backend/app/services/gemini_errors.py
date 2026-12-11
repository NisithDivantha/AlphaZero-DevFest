"""Classify Gemini API failures so we only retry the ones that can succeed later."""

from __future__ import annotations

from google.genai import errors

_TRANSIENT_STATUS = frozenset({408, 429, 500, 502, 503, 504})


def is_transient_error(exc: Exception) -> bool:
    """True if retrying may help.

    API errors are retried only for rate limits, timeouts and server-side failures. Client
    errors such as 400 (bad request) or 404 (model not found) can never succeed on retry and
    would only burn quota. Non-API errors (network drops, timeouts) are treated as transient.
    """
    if isinstance(exc, errors.APIError):
        return exc.code in _TRANSIENT_STATUS
    return True
