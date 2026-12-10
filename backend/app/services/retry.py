"""Small retry helper with exponential backoff for flaky network calls."""

from __future__ import annotations

import logging
import time
from collections.abc import Callable

logger = logging.getLogger(__name__)


def call_with_retries[T](
    fn: Callable[[], T],
    *,
    attempts: int = 3,
    base_delay_sec: float = 2.0,
    description: str = "operation",
    retry_if: Callable[[Exception], bool] = lambda _exc: True,
    sleep: Callable[[float], None] = time.sleep,
) -> T:
    """Call ``fn`` up to ``attempts`` times, re-raising the last error.

    Delay doubles after each failure (base, 2*base, ...). An error for which ``retry_if``
    returns False is re-raised immediately. ``sleep`` is injectable for tests.
    """
    if attempts < 1:
        raise ValueError("attempts must be >= 1")
    for attempt in range(1, attempts + 1):
        try:
            return fn()
        except Exception as exc:
            if attempt == attempts or not retry_if(exc):
                raise
            delay = base_delay_sec * 2 ** (attempt - 1)
            logger.warning(
                "%s failed (attempt %d/%d): %s; retrying in %.1fs",
                description, attempt, attempts, exc, delay,
            )
            sleep(delay)
    raise AssertionError("unreachable")  # pragma: no cover
