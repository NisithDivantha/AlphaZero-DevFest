"""Audio normalisation and chunking via ffmpeg.

MediaRecorder WebM files lack reliable duration headers and exceed Gemini's 30-minute
limit for diarized requests on long meetings. We re-encode to 16 kHz mono FLAC and split
into fixed-length chunks, measuring each chunk's decoded duration so offsets stay accurate.
"""

from __future__ import annotations

import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path

DEFAULT_CHUNK_SEC = 20 * 60
_FFMPEG_TIMEOUT_SEC = 30 * 60


class AudioProcessingError(RuntimeError):
    """Raised when ffmpeg is missing or fails."""


@dataclass(frozen=True, slots=True)
class AudioChunk:
    """A contiguous piece of a recording. ``offset_sec`` is relative to the recording start."""

    path: Path
    offset_sec: float
    duration_sec: float


def _require_binary(name: str) -> str:
    path = shutil.which(name)
    if path is None:
        raise AudioProcessingError(f"'{name}' not found on PATH; install ffmpeg")
    return path


def _run(cmd: list[str]) -> subprocess.CompletedProcess[str]:
    try:
        proc = subprocess.run(
            cmd, capture_output=True, text=True, check=False, timeout=_FFMPEG_TIMEOUT_SEC
        )
    except subprocess.TimeoutExpired as exc:
        raise AudioProcessingError(f"{cmd[0]} timed out") from exc
    if proc.returncode != 0:
        raise AudioProcessingError(f"{cmd[0]} failed: {proc.stderr.strip()[-500:]}")
    return proc


_PCM_BYTES_PER_SEC = 16_000 * 2  # 16 kHz, mono, s16le


def measure_duration_sec(path: Path) -> float:
    """Exact duration from the decoded PCM sample count.

    Container headers are unreliable for split files and ffmpeg's progress output is
    throttled, so we count decoded samples instead.
    """
    try:
        proc = subprocess.run(
            [
                _require_binary("ffmpeg"), "-nostdin", "-v", "error", "-i", str(path),
                "-f", "s16le", "-ac", "1", "-ar", "16000", "pipe:1",
            ],
            capture_output=True, check=False, timeout=_FFMPEG_TIMEOUT_SEC,
        )
    except subprocess.TimeoutExpired as exc:
        raise AudioProcessingError("ffmpeg timed out measuring duration") from exc
    if proc.returncode != 0:
        raise AudioProcessingError(
            f"ffmpeg failed: {proc.stderr.decode(errors='replace').strip()[-500:]}"
        )
    return len(proc.stdout) / _PCM_BYTES_PER_SEC


def split_audio(
    source: Path, workdir: Path, *, chunk_sec: int = DEFAULT_CHUNK_SEC
) -> list[AudioChunk]:
    """Re-encode ``source`` to 16 kHz mono FLAC and split it into ``chunk_sec`` pieces."""
    workdir.mkdir(parents=True, exist_ok=True)
    pattern = workdir / f"{source.stem}_%03d.flac"
    _run(
        [
            _require_binary("ffmpeg"), "-nostdin", "-v", "error", "-y", "-i", str(source),
            "-vn", "-ac", "1", "-ar", "16000", "-c:a", "flac",
            "-f", "segment", "-segment_time", str(chunk_sec), "-reset_timestamps", "1",
            str(pattern),
        ]
    )
    files = sorted(workdir.glob(f"{source.stem}_*.flac"))
    if not files:
        raise AudioProcessingError(f"No audio decoded from {source.name}")

    chunks: list[AudioChunk] = []
    offset = 0.0
    for file in files:
        duration = measure_duration_sec(file)
        chunks.append(AudioChunk(path=file, offset_sec=round(offset, 3), duration_sec=duration))
        offset += duration
    return chunks
