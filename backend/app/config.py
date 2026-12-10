"""Runtime settings read from the environment (cached)."""

from __future__ import annotations

import os
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path


def _env_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name, "").strip().lower()
    if not raw:
        return default
    return raw in {"1", "true", "yes", "on"}


@dataclass(frozen=True, slots=True)
class Settings:
    """Filesystem layout and retention policy for persisted meeting data."""

    data_dir: Path
    keep_audio_on_success: bool

    @property
    def database_path(self) -> Path:
        return self.data_dir / "meetfacilitator.db"

    @property
    def audio_dir(self) -> Path:
        """Uploaded meeting recordings, one sub-directory per job."""
        return self.data_dir / "audio"

    @property
    def work_dir(self) -> Path:
        """Scratch space for ffmpeg chunks; safe to delete at any time."""
        return self.data_dir / "work"


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings(
        data_dir=Path(os.getenv("DATA_DIR", "data")).resolve(),
        keep_audio_on_success=_env_bool("KEEP_AUDIO_ON_SUCCESS", False),
    )
