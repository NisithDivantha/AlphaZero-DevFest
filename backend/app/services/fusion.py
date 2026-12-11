"""Deterministic speaker attribution from diarization labels and Meet DOM evidence.

The remote (Meet tab) track mixes every remote participant, so we diarize it and then map
each diarization label to a participant name using the DOM "who is lit" timeline. Only
windows where exactly one remote tile is lit count as evidence; overlapping windows are
ignored for mapping and are instead reported on the segment as overlap.

The local microphone track needs no mapping: it is the local user by construction. The
local user is also excluded from the DOM evidence, because their voice is not in the
remote track.

All functions here are pure and make no network or filesystem calls.
"""

from __future__ import annotations

import bisect
import math
from collections import defaultdict
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass, field

from app.models.schemas import SpeakerInterval, TranscriptSegment


@dataclass(frozen=True, slots=True)
class FusionConfig:
    """Tunable thresholds for attribution. Defaults are conservative: prefer 'Speaker N'."""

    min_evidence_sec: float = 3.0
    min_purity: float = 0.7
    dom_only_min_coverage: float = 0.6
    overlap_min_sec: float = 0.3
    lag_search_min_sec: float = -0.5
    lag_search_max_sec: float = 1.5
    lag_search_step_sec: float = 0.25
    lag_min_relative_gain: float = 0.02
    merge_gap_sec: float = 1.2
    merge_max_chars: int = 700


@dataclass(frozen=True, slots=True)
class DiarizedSegment:
    """A diarized utterance on the session timeline (seconds)."""

    label: str
    start_sec: float
    end_sec: float
    text: str


@dataclass(frozen=True, slots=True)
class DomSpan:
    """A period during which a fixed set of remote tiles was lit."""

    start_sec: float
    end_sec: float
    names: frozenset[str]


@dataclass(frozen=True, slots=True)
class LabelMapping:
    """Result of mapping one diarization label to a participant name."""

    label: str
    name: str | None
    confidence: float
    evidence_sec: float
    purity: float


@dataclass(frozen=True, slots=True)
class FusionDiagnostics:
    """Auditable by-products of attributing one audio chunk."""

    dom_lag_sec: float
    mappings: dict[str, LabelMapping] = field(default_factory=dict)


# --------------------------------------------------------------------------- DOM timeline


def normalize_dom(
    intervals: Iterable[SpeakerInterval],
    exclude_names: Iterable[str] = (),
) -> list[DomSpan]:
    """Return sorted, non-overlapping spans of remote-only lit names.

    ``exclude_names`` (typically the local user) are removed from every set, and the
    literal Meet label "You" is always excluded. Spans left with no names are dropped.
    Any overlap between input intervals is clipped so the result is strictly ordered.
    """
    excluded = {n.strip().casefold() for n in exclude_names if n.strip()}
    excluded.add("you")

    spans: list[DomSpan] = []
    for iv in sorted(intervals, key=lambda i: (i.start_sec, i.end_sec)):
        names = frozenset(
            n.strip() for n in iv.speakers if n.strip() and n.strip().casefold() not in excluded
        )
        if names and iv.end_sec > iv.start_sec:
            spans.append(DomSpan(iv.start_sec, iv.end_sec, names))

    clipped: list[DomSpan] = []
    cursor = -math.inf
    for span in spans:
        start = max(span.start_sec, cursor)
        if span.end_sec <= start:
            continue
        clipped.append(DomSpan(start, span.end_sec, span.names))
        cursor = span.end_sec
    return clipped


class _DomIndex:
    """Binary-searchable view of DOM spans shifted by a DOM lag.

    ``lag_sec`` > 0 means the DOM highlight appears later than the audio, so DOM times are
    shifted earlier by that amount to land on the audio timeline.
    """

    def __init__(self, spans: Sequence[DomSpan], lag_sec: float = 0.0) -> None:
        self._spans = spans
        self._lag = lag_sec
        self._ends = [s.end_sec - lag_sec for s in spans]

    def overlapping(
        self, start_sec: float, end_sec: float
    ) -> Iterator[tuple[float, float, frozenset[str]]]:
        """Yield (start, end, names) pieces of DOM spans clipped to [start_sec, end_sec]."""
        idx = bisect.bisect_right(self._ends, start_sec)
        while idx < len(self._spans):
            span = self._spans[idx]
            span_start = span.start_sec - self._lag
            if span_start >= end_sec:
                break
            lo = max(start_sec, span_start)
            hi = min(end_sec, self._ends[idx])
            if hi > lo:
                yield lo, hi, span.names
            idx += 1


# --------------------------------------------------------------------------- evidence


def compute_evidence(
    segments: Sequence[DiarizedSegment], index: _DomIndex
) -> dict[str, dict[str, float]]:
    """Seconds of single-tile DOM evidence per diarization label and participant name."""
    evidence: dict[str, dict[str, float]] = defaultdict(lambda: defaultdict(float))
    for seg in segments:
        for lo, hi, names in index.overlapping(seg.start_sec, seg.end_sec):
            if len(names) == 1:
                (name,) = names
                evidence[seg.label][name] += hi - lo
    return {label: dict(by_name) for label, by_name in evidence.items()}


def _concentration_score(evidence: dict[str, dict[str, float]]) -> float:
    return sum(max(by_name.values()) for by_name in evidence.values() if by_name)


def estimate_dom_lag(
    segments: Sequence[DiarizedSegment],
    spans: Sequence[DomSpan],
    cfg: FusionConfig,
) -> float:
    """Pick the global DOM lag that makes each label's evidence most concentrated.

    Falls back to 0.0 unless a non-zero lag improves the score by at least
    ``cfg.lag_min_relative_gain``, so noise cannot introduce a spurious shift.
    """
    if not segments or not spans:
        return 0.0

    steps = int(round((cfg.lag_search_max_sec - cfg.lag_search_min_sec) / cfg.lag_search_step_sec))
    candidates = [cfg.lag_search_min_sec + i * cfg.lag_search_step_sec for i in range(steps + 1)]
    scores = {
        lag: _concentration_score(compute_evidence(segments, _DomIndex(spans, lag)))
        for lag in candidates
    }
    baseline = _concentration_score(compute_evidence(segments, _DomIndex(spans, 0.0)))
    best_lag = min(scores, key=lambda lag: (-scores[lag], abs(lag)))
    if scores[best_lag] > baseline * (1.0 + cfg.lag_min_relative_gain):
        return round(best_lag, 3)
    return 0.0


def map_labels(
    evidence: dict[str, dict[str, float]],
    labels: Iterable[str],
    cfg: FusionConfig,
) -> dict[str, LabelMapping]:
    """Map each label to its best-supported name, or to None when evidence is weak.

    Several labels may map to the same name (diarization over-split). A label whose
    evidence is split between names (diarization under-split) fails the purity test and
    stays unmapped rather than guessing.
    """
    mappings: dict[str, LabelMapping] = {}
    for label in labels:
        by_name = evidence.get(label, {})
        total = sum(by_name.values())
        if total <= 0.0:
            mappings[label] = LabelMapping(label, None, 0.0, 0.0, 0.0)
            continue
        best_name = max(by_name, key=lambda n: (by_name[n], n))
        purity = by_name[best_name] / total
        confidence = round(purity * min(1.0, total / (cfg.min_evidence_sec * 3.0)), 3)
        accepted = total >= cfg.min_evidence_sec and purity >= cfg.min_purity
        mappings[label] = LabelMapping(
            label=label,
            name=best_name if accepted else None,
            confidence=confidence,
            evidence_sec=round(total, 3),
            purity=round(purity, 3),
        )
    return mappings


# --------------------------------------------------------------------------- attribution


class SpeakerNamer:
    """Assigns stable 'Speaker N' names to diarization labels that could not be mapped."""

    def __init__(self) -> None:
        self._names: dict[str, str] = {}

    def name_for(self, label: str) -> str:
        if label not in self._names:
            self._names[label] = f"Speaker {len(self._names) + 1}"
        return self._names[label]


def _clamp01(value: float) -> float:
    return round(max(0.0, min(1.0, value)), 3)


def attribute_segments(
    segments: Sequence[DiarizedSegment],
    index: _DomIndex,
    mappings: dict[str, LabelMapping],
    *,
    namer: SpeakerNamer,
    cfg: FusionConfig,
) -> list[TranscriptSegment]:
    """Resolve each diarized segment to a speaker and record any DOM overlap."""
    result: list[TranscriptSegment] = []
    for seg in segments:
        duration = max(seg.end_sec - seg.start_sec, 1e-6)
        presence: dict[str, float] = defaultdict(float)
        overlap_sec = 0.0
        overlap_names: set[str] = set()
        for lo, hi, names in index.overlapping(seg.start_sec, seg.end_sec):
            for name in names:
                presence[name] += hi - lo
            if len(names) > 1:
                overlap_sec += hi - lo
                overlap_names |= names

        mapping = mappings.get(seg.label)
        if mapping is not None and mapping.name is not None:
            speaker = mapping.name
            source = "fused"
            confidence = mapping.confidence
            lit = {n for n, sec in presence.items() if sec >= cfg.overlap_min_sec}
            if lit and speaker not in lit:
                confidence *= 0.5  # DOM contradicts the acoustic mapping: flag, don't override
        else:
            dominant = max(presence, key=lambda n: (presence[n], n), default=None)
            coverage = presence[dominant] / duration if dominant else 0.0
            if dominant and coverage >= cfg.dom_only_min_coverage and overlap_sec < duration / 2:
                speaker, source, confidence = dominant, "dom-only", 0.5 * coverage
            else:
                speaker, source = namer.name_for(seg.label), "diarization-only"
                confidence = mapping.confidence if mapping else 0.0

        is_overlap = overlap_sec >= cfg.overlap_min_sec
        overlap_speakers = sorted(overlap_names | {speaker}) if is_overlap else []
        result.append(
            TranscriptSegment(
                id="",
                timestamp_sec=round(max(0.0, seg.start_sec), 2),
                end_sec=round(max(0.0, seg.end_sec), 2),
                speaker=speaker,
                track="remote",
                text=seg.text,
                is_overlap=is_overlap,
                overlap_speakers=overlap_speakers,
                confidence=_clamp01(confidence),
                speaker_source=source,
                speaker_label=seg.label,
            )
        )
    return result


def attribute_remote_chunk(
    segments: Sequence[DiarizedSegment],
    dom_spans: Sequence[DomSpan],
    *,
    namer: SpeakerNamer,
    cfg: FusionConfig | None = None,
) -> tuple[list[TranscriptSegment], FusionDiagnostics]:
    """Attribute one diarized audio chunk. Labels are only meaningful within a chunk."""
    cfg = cfg or FusionConfig()
    lag = estimate_dom_lag(segments, dom_spans, cfg)
    index = _DomIndex(dom_spans, lag)
    evidence = compute_evidence(segments, index)
    mappings = map_labels(evidence, {s.label for s in segments}, cfg)
    attributed = attribute_segments(segments, index, mappings, namer=namer, cfg=cfg)
    return attributed, FusionDiagnostics(dom_lag_sec=lag, mappings=mappings)


def local_track_segments(
    segments: Sequence[DiarizedSegment], local_speaker_name: str
) -> list[TranscriptSegment]:
    """Segments from the local microphone track, attributed to the local user."""
    return [
        TranscriptSegment(
            id="",
            timestamp_sec=round(max(0.0, seg.start_sec), 2),
            end_sec=round(max(0.0, seg.end_sec), 2),
            speaker=local_speaker_name,
            track="local",
            text=seg.text,
            confidence=1.0,
            speaker_source="local-track",
        )
        for seg in segments
    ]


def resolve_speakers_in_window(
    intervals: Iterable[SpeakerInterval],
    start_sec: float,
    end_sec: float,
    *,
    exclude: Iterable[str] = (),
    min_presence_sec: float = 0.3,
) -> tuple[list[str], bool]:
    """Names lit in [start_sec, end_sec] (most present first) and whether tiles overlapped.

    Used for live captions, where there is no diarization: the DOM timeline is the only
    evidence. ``exclude`` removes the local user (their voice is on the local track). A name
    needs ``min_presence_sec`` of lit time (capped at half the window, so very short captions
    still resolve) to count.
    """
    threshold = min(min_presence_sec, max(0.0, (end_sec - start_sec) / 2))
    presence: dict[str, float] = defaultdict(float)
    overlap_sec = 0.0
    for span in normalize_dom(intervals, exclude_names=exclude):
        lo, hi = max(start_sec, span.start_sec), min(end_sec, span.end_sec)
        if hi <= lo:
            continue
        for name in span.names:
            presence[name] += hi - lo
        if len(span.names) > 1:
            overlap_sec += hi - lo
    names = [
        name
        for name, seconds in sorted(presence.items(), key=lambda kv: (-kv[1], kv[0]))
        if seconds >= threshold
    ]
    return names, bool(names) and overlap_sec >= threshold


# --------------------------------------------------------------------------- assembly


def _end(seg: TranscriptSegment) -> float:
    return seg.end_sec if seg.end_sec is not None else seg.timestamp_sec


def merge_tracks(
    remote: Sequence[TranscriptSegment],
    local: Sequence[TranscriptSegment],
    cfg: FusionConfig | None = None,
) -> list[TranscriptSegment]:
    """Interleave tracks chronologically and flag local/remote simultaneous speech."""
    cfg = cfg or FusionConfig()
    remote_sorted = sorted(remote, key=lambda s: (s.timestamp_sec, _end(s)))
    updates: dict[int, set[str]] = defaultdict(set)  # id(segment) -> extra overlap speakers

    for loc in local:
        for rem in remote_sorted:
            if rem.timestamp_sec >= _end(loc):
                break
            overlap = min(_end(loc), _end(rem)) - max(loc.timestamp_sec, rem.timestamp_sec)
            if overlap >= cfg.overlap_min_sec:
                updates[id(loc)].add(rem.speaker)
                updates[id(rem)].add(loc.speaker)

    def apply(seg: TranscriptSegment) -> TranscriptSegment:
        extra = updates.get(id(seg))
        if not extra:
            return seg
        speakers = sorted({seg.speaker, *seg.overlap_speakers, *extra})
        return seg.model_copy(update={"is_overlap": True, "overlap_speakers": speakers})

    merged = [apply(s) for s in (*remote_sorted, *local)]
    merged.sort(key=lambda s: (s.timestamp_sec, _end(s), s.track))
    return merged


def merge_adjacent(
    segments: Sequence[TranscriptSegment], cfg: FusionConfig | None = None
) -> list[TranscriptSegment]:
    """Join consecutive non-overlapping segments by the same speaker on the same track."""
    cfg = cfg or FusionConfig()
    merged: list[TranscriptSegment] = []
    for seg in segments:
        prev = merged[-1] if merged else None
        if (
            prev is not None
            and not prev.is_overlap
            and not seg.is_overlap
            and prev.speaker == seg.speaker
            and prev.track == seg.track
            and seg.timestamp_sec - _end(prev) <= cfg.merge_gap_sec
            and len(prev.text) + len(seg.text) + 1 <= cfg.merge_max_chars
        ):
            confidences = [c for c in (prev.confidence, seg.confidence) if c is not None]
            merged[-1] = prev.model_copy(
                update={
                    "text": f"{prev.text} {seg.text}".strip(),
                    "end_sec": max(_end(prev), _end(seg)),
                    "confidence": min(confidences) if confidences else None,
                }
            )
        else:
            merged.append(seg)
    return merged


def assign_ids(segments: Sequence[TranscriptSegment]) -> list[TranscriptSegment]:
    """Give every segment a stable, ordered id (seg-00001, ...)."""
    return [seg.model_copy(update={"id": f"seg-{i:05d}"}) for i, seg in enumerate(segments, 1)]
