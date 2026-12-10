"""SQLite access: one short-lived connection per operation, WAL mode, versioned schema.

Connections are not shared between threads (FastAPI runs sync endpoints and background
jobs in thread pools), which keeps this module free of locking. Swapping to Postgres later
means replacing this class and the SQL in the two repositories that use it.
"""

from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

_MIGRATIONS: tuple[str, ...] = (
    # v1
    """
    CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        local_speaker_name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        agenda_json TEXT NOT NULL DEFAULT '[]',
        keywords_json TEXT NOT NULL DEFAULT '[]',
        participants_json TEXT NOT NULL DEFAULT '[]',
        clips_received INTEGER NOT NULL DEFAULT 0,
        total_tokens_used INTEGER NOT NULL DEFAULT 0,
        latest_pulse_json TEXT
    );

    CREATE TABLE speaker_intervals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        start_sec REAL NOT NULL,
        end_sec REAL NOT NULL,
        payload_json TEXT NOT NULL
    );
    CREATE INDEX idx_intervals_session_time ON speaker_intervals(session_id, start_sec);

    CREATE TABLE transcript_segments (
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        segment_id TEXT NOT NULL,
        timestamp_sec REAL NOT NULL,
        track TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (session_id, segment_id)
    );
    CREATE INDEX idx_segments_order ON transcript_segments(session_id, timestamp_sec, track);

    CREATE TABLE jobs (
        job_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        stage TEXT NOT NULL DEFAULT 'queued',
        progress_current INTEGER NOT NULL DEFAULT 0,
        progress_total INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        params_json TEXT NOT NULL,
        result_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );
    CREATE INDEX idx_jobs_session ON jobs(session_id, created_at);
    """,
)


class Database:
    """Opens connections to a SQLite file and applies schema migrations on creation."""

    def __init__(self, path: Path | str) -> None:
        self._path = Path(path)
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._migrate()

    @property
    def path(self) -> Path:
        return self._path

    @contextmanager
    def connect(self) -> Iterator[sqlite3.Connection]:
        """Autocommit connection (use :meth:`transaction` for multi-statement writes)."""
        conn = sqlite3.connect(self._path, timeout=30.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA synchronous = NORMAL")
        try:
            yield conn
        finally:
            conn.close()

    @contextmanager
    def transaction(self) -> Iterator[sqlite3.Connection]:
        """Run a block atomically; rolls back on any exception."""
        with self.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                yield conn
            except BaseException:
                conn.execute("ROLLBACK")
                raise
            conn.execute("COMMIT")

    def _migrate(self) -> None:
        with self.connect() as conn:
            conn.execute("PRAGMA journal_mode = WAL")
            version = conn.execute("PRAGMA user_version").fetchone()[0]
            for target, script in enumerate(_MIGRATIONS, start=1):
                if version >= target:
                    continue
                conn.executescript(
                    f"BEGIN IMMEDIATE;\n{script}\nPRAGMA user_version = {target};\nCOMMIT;"
                )
