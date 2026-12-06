"""Google Gemini API integration using the official google-genai SDK."""

from __future__ import annotations

import logging
import mimetypes
import os
import re
import tempfile
import time
from pathlib import Path
from uuid import uuid4

from google import genai
from google.genai import types
from pydantic import BaseModel, Field

from app.models.schemas import (
    AgendaItem,
    AskResponse,
    FacilitatorPulse,
    FinalMeetingReport,
    InsightLanguage,
    SpeakerInterval,
    TrackType,
    TranscriptSegment,
)

logger = logging.getLogger(__name__)


class _ChunkSegmentLLM(BaseModel):
    """Structured segment emitted by Gemini for a single 15-second audio chunk."""

    offset_sec: float = Field(default=0.0, ge=0.0)
    speaker: str = "Speaker"
    text: str = ""
    is_overlap: bool = False
    overlap_speakers: list[str] = Field(default_factory=list)


class _ChunkTranscriptionLLM(BaseModel):
    """Structured list of utterances transcribed from an audio chunk."""

    segments: list[_ChunkSegmentLLM] = Field(default_factory=list)


class _FinalizationLLM(BaseModel):
    """Structured post-meeting synthesis returned by Gemini during finalization."""

    title: str
    facilitator: FacilitatorPulse
    clean_transcript: list[TranscriptSegment] = Field(default_factory=list)
    follow_up_email: str


TRANSCRIPTION_SYSTEM_PROMPT = """\
You are a verbatim bilingual meeting transcriber specializing in Sri Lankan \
English, Sinhala, and intra-sentence Sinhala-English code-switching.

CRITICAL RULES:
1. NEVER translate Sinhala to English or English to Sinhala.
2. Transcribe Sinhala words STRICTLY in native Sinhala Unicode script (e.g., \
"අපි backend deployment එක Friday වලට push කරමු").
3. Keep English words, technical terms, product names, and acronyms in English script verbatim.
4. Preserve natural code-switching seamlessly within the same sentence.
5. Do NOT fabricate speech. If the audio contains only silence, keyboard noise, \
or unintelligible background noise, return an empty segments list.
6. When overlapping speech occurs (multiple people talking simultaneously or interrupting), \
emit separate utterances in chronological order with `is_overlap=true` and list all \
simultaneous speakers in `overlap_speakers`.
7. Map remote speakers to the exact participant names provided in the DOM Speaker Timeline \
when timestamps align.
8. STRICT LANGUAGE & SCRIPT CONSTRAINT: ONLY Sinhala (Sinhala Unicode script U+0D80–U+0DFF) \
and English (Latin script) are spoken in this meeting. NEVER output Tamil, Hindi/Devanagari, \
Malayalam, Telugu, Arabic, Chinese, Japanese, Korean, or any other language or script. \
If unclear audio resembles another language, interpret it strictly within Sri Lankan \
Sinhala/English context, or omit the utterance if unintelligible.
"""

FACILITATOR_SYSTEM_PROMPT = """\
You are an expert bilingual Google Meet AI Facilitator fluent in English, Sinhala, \
and Sri Lankan workplace Sinhala-English code-switching.

Your job is to distill live meeting transcripts into crisp, actionable, high-signal \
facilitator insights:
- `executive_summary`: 2 to 5 concise bullets capturing the arc of the discussion.
- `decisions`: concrete decisions explicitly agreed upon (never invent unmade decisions).
- `open_questions`: unresolved questions, blockers, or items needing follow-up.
- `action_items`: concrete next steps with `task`, `owner` (exact name or "Unassigned"), \
`deadline` (or null), and `status` ("open" or "done").
- `agenda_updates`: preserve EVERY provided agenda item's exact `id` and `topic`; \
set `covered=true` once meaningfully discussed and add a concise 1-sentence `notes` summary.
- `language_mix`: short label describing observed languages (e.g., "Sinhala-English Code-Switched").
"""

QA_SYSTEM_PROMPT = """\
You are an in-meeting bilingual AI Facilitator assistant.
The user may ask questions in English, Sinhala Unicode, or Singlish \
(romanized Sinhala such as "Action items monawada?" or "Deploy kawadada decide kale?").

RULES:
1. Ground EVERY claim strictly in the provided meeting transcript and facilitator context.
2. If the transcript does not contain the answer, clearly state that it has not been \
discussed yet.
3. Return supporting `citations` referencing exact `segment_id`, `timestamp_sec`, \
`speaker`, and short verbatim `excerpt` quotes from the transcript.
4. Detect the user's question language in `language_detected` ("English", "Sinhala", \
"Singlish", or "Bilingual").
5. Respond clearly in the requested output language while respecting Singlish/Sinhala \
questions naturally.
"""

FINALIZE_SYSTEM_PROMPT = """\
You are finalizing a bilingual English / Sinhala / code-switched Google Meet session.

TASKS:
1. Produce a clean, accurate, speaker-attributed `clean_transcript` aligned with the \
provided DOM Speaker Timeline. NEVER translate Sinhala to English; preserve Sinhala \
words in Sinhala Unicode script and English technical terms verbatim. ONLY output \
Sinhala (U+0D80–U+0DFF) and English (Latin script) — NEVER include Tamil, Hindi, \
Malayalam, or any other language or script. Tag simultaneous interruptions with \
`is_overlap=true` and `overlap_speakers`.
2. Produce a comprehensive `facilitator` summary (`executive_summary`, `decisions`, \
`open_questions`, `action_items`, `agenda_updates`, `language_mix`).
3. Draft a polished, ready-to-send `follow_up_email` summarizing key decisions, \
open questions, and action items with owners and deadlines.
"""


_DISALLOWED_SCRIPT_RE = re.compile(
    r"[^\u0009\u000A\u000D\u0020-\u007E\u00A0-\u00FF\u0D80-\u0DFF\u2000-\u206F]"
)
_MULTI_SPACE_RE = re.compile(r"[ \t]{2,}")


def sanitize_sinhala_english_text(text: str) -> str:
    """Ensure transcript text contains only Sinhala Unicode, English/Latin, and punctuation.

    Preserves Sinhala ZWJ/ZWNJ (U+200C/U+200D) required for conjuncts like ශ්‍රී and ක්‍ර.
    Drops the entire utterance if >= 40% of non-whitespace characters belong to other scripts
    (e.g. Tamil, Hindi, Malayalam, CJK hallucinations on noisy audio).
    """
    stripped = text.strip()
    if not stripped:
        return ""

    non_ws = [ch for ch in stripped if not ch.isspace()]
    if not non_ws:
        return ""

    disallowed_count = sum(1 for ch in non_ws if _DISALLOWED_SCRIPT_RE.match(ch))
    if disallowed_count == 0:
        return stripped

    if disallowed_count / len(non_ws) >= 0.4:
        return ""

    cleaned = _DISALLOWED_SCRIPT_RE.sub("", stripped)
    return _MULTI_SPACE_RE.sub(" ", cleaned).strip()


def format_timestamp(seconds: float) -> str:
    """Format seconds as MM:SS for readable prompts and Markdown exports."""
    total_sec = max(0, int(seconds))
    mins, secs = divmod(total_sec, 60)
    return f"{mins:02d}:{secs:02d}"


def build_markdown_report(
    *,
    title: str,
    facilitator: FacilitatorPulse,
    clean_transcript: list[TranscriptSegment],
    follow_up_email: str,
) -> str:
    """Render a deterministic, well-structured Markdown meeting report."""
    lines: list[str] = [
        f"# {title}",
        "",
        f"**Language Mix:** {facilitator.language_mix}",
        "",
        "## Executive Summary",
    ]
    if facilitator.executive_summary:
        lines.extend(f"- {bullet}" for bullet in facilitator.executive_summary)
    else:
        lines.append("- No summary points recorded.")

    if facilitator.agenda_updates:
        lines.extend(["", "## Agenda Tracker"])
        for item in facilitator.agenda_updates:
            mark = "x" if item.covered else " "
            note_suffix = f" — {item.notes}" if item.notes else ""
            lines.append(f"- [{mark}] **{item.topic}**{note_suffix}")

    lines.extend(["", "## Decisions"])
    if facilitator.decisions:
        lines.extend(f"- {decision}" for decision in facilitator.decisions)
    else:
        lines.append("- No formal decisions recorded.")

    lines.extend(["", "## Open Questions"])
    if facilitator.open_questions:
        lines.extend(f"- {question}" for question in facilitator.open_questions)
    else:
        lines.append("- No unresolved open questions.")

    lines.extend(["", "## Action Items"])
    if facilitator.action_items:
        lines.append("| Task | Owner | Deadline | Status |")
        lines.append("| --- | --- | --- | --- |")
        for action in facilitator.action_items:
            deadline = action.deadline or "TBD"
            lines.append(
                f"| {action.task} | {action.owner} | {deadline} | {action.status} |"
            )
    else:
        lines.append("- No action items captured.")

    lines.extend(["", "## Follow-up Email", "", follow_up_email.strip() or "(None)"])

    lines.extend(["", "## Transcript"])
    if clean_transcript:
        for seg in clean_transcript:
            ts = format_timestamp(seg.timestamp_sec)
            overlap_tag = (
                f" *(Overlap: {', '.join(seg.overlap_speakers)})*"
                if seg.is_overlap and seg.overlap_speakers
                else (" *(Overlap)*" if seg.is_overlap else "")
            )
            lines.append(f"- **[{ts}] {seg.speaker}**{overlap_tag}: {seg.text}")
    else:
        lines.append("- No transcript segments captured.")

    return "\n".join(lines).strip() + "\n"


def _format_transcript_for_prompt(segments: list[TranscriptSegment]) -> str:
    if not segments:
        return "(No transcript segments yet)"
    formatted = []
    for seg in segments:
        ts = format_timestamp(seg.timestamp_sec)
        overlap_note = (
            f" [OVERLAP: {', '.join(seg.overlap_speakers)}]" if seg.is_overlap else ""
        )
        formatted.append(
            f"[{seg.id} | {ts} | {seg.track} | {seg.speaker}{overlap_note}]: {seg.text}"
        )
    return "\n".join(formatted)


def _format_intervals_for_prompt(intervals: list[SpeakerInterval]) -> str:
    if not intervals:
        return "(No DOM speaker intervals available for this window)"
    lines = []
    for iv in intervals:
        speakers = ", ".join(iv.speakers) if iv.speakers else "Unknown"
        overlap_flag = " [OVERLAP]" if iv.is_overlap else ""
        lines.append(
            f"- {iv.start_sec:.1f}s to {iv.end_sec:.1f}s: {speakers}{overlap_flag}"
        )
    return "\n".join(lines)


def _match_interval_for_timestamp(
    timestamp_sec: float,
    intervals: list[SpeakerInterval],
) -> SpeakerInterval | None:
    for iv in intervals:
        if iv.start_sec - 0.75 <= timestamp_sec <= iv.end_sec + 0.75:
            return iv
    return None


def _language_directive(output_language: InsightLanguage) -> str:
    if output_language == "Sinhala":
        return (
            "Write all summaries, decisions, open questions, notes, and email prose in "
            "natural Sinhala Unicode script (you may keep standard English technical terms "
            "and proper nouns)."
        )
    if output_language == "Bilingual":
        return (
            "Write concise, clear insights in a Bilingual English + Sinhala format suitable "
            "for Sri Lankan teams (clear English main points with key Sinhala context or "
            "exact Sinhala terms preserved naturally)."
        )
    return (
        "Write all summaries, decisions, open questions, notes, and email prose in clear English."
    )


def _resolve_thinking_level(raw: str | None) -> types.ThinkingLevel:
    """Resolve an env/config thinking level string into a valid ThinkingLevel enum."""
    normalized = (raw or "HIGH").strip().upper()
    return getattr(types.ThinkingLevel, normalized, types.ThinkingLevel.HIGH)


class GeminiService:
    """Wrapper over google-genai for transcription, facilitator pulses, Q&A, and finalization."""

    def __init__(
        self,
        *,
        api_key: str | None = None,
        transcribe_model: str | None = None,
        reasoning_model: str | None = None,
        finalize_thinking_level: str | None = None,
    ) -> None:
        self.api_key = api_key if api_key is not None else os.getenv("GEMINI_API_KEY", "")
        self.reasoning_model = (
            reasoning_model
            or os.getenv("REASONING_MODEL", "").strip()
            or "gemini-3.5-flash-lite"
        )
        configured_transcribe = (
            transcribe_model
            or os.getenv("TRANSCRIBE_MODEL", "").strip()
        )
        self.transcribe_model = configured_transcribe or self.reasoning_model
        self.finalize_thinking_level = _resolve_thinking_level(
            finalize_thinking_level or os.getenv("FINALIZE_THINKING_LEVEL", "HIGH")
        )
        self.last_usage_tokens: int = 0
        self._client: genai.Client | None = None

    def _get_client(self) -> genai.Client:
        if self._client is not None:
            return self._client
        key = self.api_key or os.getenv("GEMINI_API_KEY", "").strip()
        if not key:
            raise RuntimeError(
                "GEMINI_API_KEY is not configured. Add it to backend/.env before calling Gemini."
            )
        self._client = genai.Client(api_key=key)
        return self._client

    def transcribe_audio_chunk(
        self,
        *,
        audio_bytes: bytes,
        mime_type: str,
        track: TrackType,
        chunk_start_sec: float,
        recent_context: list[TranscriptSegment],
        keywords: list[str],
        speaker_intervals: list[SpeakerInterval],
        local_speaker_name: str = "You",
        participants: list[str] | None = None,
    ) -> list[TranscriptSegment]:
        """Transcribe a 15-second local or remote audio chunk with DOM speaker alignment."""
        if not audio_bytes:
            return []

        client = self._get_client()
        remote_participants = [
            p
            for p in (participants or [])
            if p.strip() and p.strip().lower() != local_speaker_name.strip().lower()
        ]
        all_keywords = list(dict.fromkeys([*keywords, *remote_participants]))
        keywords_text = ", ".join(all_keywords) if all_keywords else "(none)"
        participants_text = ", ".join(remote_participants) if remote_participants else "(unknown)"
        context_text = _format_transcript_for_prompt(recent_context[-2:])
        intervals_text = _format_intervals_for_prompt(speaker_intervals)

        track_guidance = (
            "This audio is the LOCAL user microphone track. "
            f"Attribute speech to '{local_speaker_name}'."
            if track == "local"
            else (
                "This audio is the REMOTE Google Meet tab track (other participants). "
                f"Known remote participants in this call: {participants_text}. "
                "Match each speaker to the DOM Speaker Timeline below, or to a known remote "
                "participant if only one other participant is speaking."
            )
        )

        prompt = (
            f"{track_guidance}\n"
            f"Chunk start offset in meeting: {chunk_start_sec:.2f}s.\n"
            f"Custom vocabulary / names / acronyms: {keywords_text}\n\n"
            f"Recent transcript context (last 2 lines, do not repeat unless re-spoken):\n"
            f"{context_text}\n\n"
            f"DOM Active Speaker Timeline for this chunk:\n{intervals_text}\n\n"
            "Return JSON matching the schema with `offset_sec` relative to the start of this chunk."
        )

        normalized_mime = (mime_type or "audio/webm").split(";")[0].strip()
        audio_part = types.Part.from_bytes(data=audio_bytes, mime_type=normalized_mime)

        response_config = types.GenerateContentConfig(
            system_instruction=TRANSCRIPTION_SYSTEM_PROMPT,
            response_mime_type="application/json",
            response_schema=_ChunkTranscriptionLLM,
            temperature=0.1,
        )

        try:
            response = client.models.generate_content(
                model=self.transcribe_model,
                contents=[audio_part, prompt],
                config=response_config,
            )
        except Exception as exc:
            if (
                self.transcribe_model != self.reasoning_model
                and ("404" in str(exc) or "NOT_FOUND" in str(exc))
            ):
                logger.warning(
                    "Model '%s' unavailable (%s); falling back to '%s'.",
                    self.transcribe_model,
                    exc,
                    self.reasoning_model,
                )
                self.transcribe_model = self.reasoning_model
                response = client.models.generate_content(
                    model=self.reasoning_model,
                    contents=[audio_part, prompt],
                    config=response_config,
                )
            else:
                raise

        usage = getattr(response, "usage_metadata", None)
        if usage is not None:
            total = getattr(usage, "total_token_count", None)
            if isinstance(total, int) and total > 0:
                self.last_usage_tokens = total
            else:
                prompt_toks = getattr(usage, "prompt_token_count", 0) or 0
                cand_toks = getattr(usage, "candidates_token_count", 0) or 0
                self.last_usage_tokens = int(prompt_toks) + int(cand_toks)
        else:
            self.last_usage_tokens = 0

        parsed = (
            response.parsed
            if isinstance(response.parsed, _ChunkTranscriptionLLM)
            else _ChunkTranscriptionLLM.model_validate_json(response.text or '{"segments": []}')
        )

        segments: list[TranscriptSegment] = []
        for raw_seg in parsed.segments:
            cleaned_text = sanitize_sinhala_english_text(raw_seg.text)
            if not cleaned_text:
                continue

            abs_ts = round(max(0.0, chunk_start_sec + max(0.0, raw_seg.offset_sec)), 2)
            matched_iv = _match_interval_for_timestamp(abs_ts, speaker_intervals)

            if track == "local":
                speaker = local_speaker_name
            else:
                speaker = raw_seg.speaker.strip()
                is_generic = not speaker or speaker.lower() in {
                    "speaker",
                    "unknown",
                    "remote",
                    "participant",
                    "speaker 1",
                    "speaker 2",
                }
                if is_generic:
                    remote_iv_speakers = (
                        [
                            s
                            for s in matched_iv.speakers
                            if s.lower() != local_speaker_name.strip().lower()
                        ]
                        if matched_iv
                        else []
                    )
                    if remote_iv_speakers:
                        speaker = remote_iv_speakers[0]
                    elif matched_iv and matched_iv.speakers:
                        speaker = matched_iv.speakers[0]
                    elif len(remote_participants) == 1:
                        speaker = remote_participants[0]
                    else:
                        speaker = "Participant"

            is_overlap = raw_seg.is_overlap or bool(matched_iv and matched_iv.is_overlap)
            overlap_speakers = list(dict.fromkeys(raw_seg.overlap_speakers))
            if is_overlap and not overlap_speakers and matched_iv:
                overlap_speakers = list(dict.fromkeys(matched_iv.speakers))
            if is_overlap and track == "local" and local_speaker_name not in overlap_speakers:
                overlap_speakers = [local_speaker_name, *overlap_speakers]

            segments.append(
                TranscriptSegment(
                    id=f"{track[:3]}-{int(abs_ts * 100)}-{uuid4().hex[:6]}",
                    timestamp_sec=abs_ts,
                    speaker=speaker,
                    track=track,
                    text=cleaned_text,
                    is_overlap=is_overlap,
                    overlap_speakers=overlap_speakers,
                )
            )

        return segments

    def generate_facilitator_pulse(
        self,
        *,
        title: str,
        transcript: list[TranscriptSegment],
        agenda: list[AgendaItem],
        keywords: list[str],
        output_language: InsightLanguage = "Bilingual",
    ) -> FacilitatorPulse:
        """Generate structured live facilitator insights in the requested language."""
        if not transcript:
            return FacilitatorPulse(
                executive_summary=[],
                decisions=[],
                open_questions=[],
                action_items=[],
                agenda_updates=list(agenda),
                language_mix="Waiting for speech",
            )

        client = self._get_client()
        agenda_lines = (
            "\n".join(
                f"- id={item.id} | covered={item.covered} | topic={item.topic}"
                for item in agenda
            )
            if agenda
            else "(No pre-set agenda items)"
        )
        keywords_text = ", ".join(keywords) if keywords else "(none)"
        transcript_text = _format_transcript_for_prompt(transcript)

        directive = _language_directive(output_language)
        prompt = (
            f"Meeting title: {title}\n"
            f"Output language preference: {output_language}. {directive}\n"
            f"Custom keywords / participant names: {keywords_text}\n\n"
            f"Current Agenda:\n{agenda_lines}\n\n"
            f"Transcript so far:\n{transcript_text}\n\n"
            "Produce the updated FacilitatorPulse JSON."
        )

        response = client.models.generate_content(
            model=self.reasoning_model,
            contents=prompt,
            config=types.GenerateContentConfig(
                system_instruction=FACILITATOR_SYSTEM_PROMPT,
                response_mime_type="application/json",
                response_schema=FacilitatorPulse,
                temperature=0.2,
            ),
        )

        return (
            response.parsed
            if isinstance(response.parsed, FacilitatorPulse)
            else FacilitatorPulse.model_validate_json(response.text or "{}")
        )

    def answer_meeting_question(
        self,
        *,
        question: str,
        transcript: list[TranscriptSegment],
        latest_pulse: FacilitatorPulse | None,
        output_language: InsightLanguage = "Bilingual",
    ) -> AskResponse:
        """Answer an in-meeting question in English, Sinhala, or Singlish with citations."""
        if not transcript:
            return AskResponse(
                answer=(
                    "No meeting speech has been transcribed yet. "
                    "Start recording or upload demo audio first."
                ),
                citations=[],
                language_detected="English",
            )

        client = self._get_client()
        transcript_text = _format_transcript_for_prompt(transcript)
        pulse_summary = (
            latest_pulse.model_dump_json(indent=2)
            if latest_pulse is not None
            else "(No facilitator pulse generated yet)"
        )

        directive = _language_directive(output_language)
        prompt = (
            f"User question: {question}\n"
            f"Requested response language: {output_language}. {directive}\n\n"
            f"Latest Facilitator Pulse:\n{pulse_summary}\n\n"
            f"Full Transcript:\n{transcript_text}\n\n"
            "Answer strictly using the transcript and return exact citations."
        )

        response = client.models.generate_content(
            model=self.reasoning_model,
            contents=prompt,
            config=types.GenerateContentConfig(
                system_instruction=QA_SYSTEM_PROMPT,
                response_mime_type="application/json",
                response_schema=AskResponse,
                temperature=0.2,
            ),
        )

        return (
            response.parsed
            if isinstance(response.parsed, AskResponse)
            else AskResponse.model_validate_json(response.text or "{}")
        )

    def finalize_meeting(
        self,
        *,
        title: str,
        transcript: list[TranscriptSegment],
        agenda: list[AgendaItem],
        keywords: list[str],
        speaker_intervals: list[SpeakerInterval],
        audio_bytes: bytes | None = None,
        audio_mime_type: str = "audio/webm",
        output_language: InsightLanguage = "Bilingual",
    ) -> FinalMeetingReport:
        """Finalize meeting via Gemini File API (when audio is present) and build report."""
        client = self._get_client()
        agenda_lines = (
            "\n".join(f"- id={item.id} | topic={item.topic}" for item in agenda)
            if agenda
            else "(No pre-set agenda items)"
        )
        keywords_text = ", ".join(keywords) if keywords else "(none)"
        intervals_text = _format_intervals_for_prompt(speaker_intervals)
        draft_transcript_text = _format_transcript_for_prompt(transcript)
        directive = _language_directive(output_language)

        prompt = (
            f"Meeting title: {title}\n"
            f"Output language preference: {output_language}. {directive}\n"
            f"Custom keywords / participant names: {keywords_text}\n\n"
            f"Agenda:\n{agenda_lines}\n\n"
            f"DOM Active Speaker Timeline:\n{intervals_text}\n\n"
            f"Live Draft Transcript:\n{draft_transcript_text}\n\n"
            "Produce the final structured meeting report JSON including refined clean_transcript, "
            "facilitator pulse, and follow_up_email."
        )

        uploaded_file = None
        tmp_path: Path | None = None
        try:
            contents: list[object] = []
            if audio_bytes:
                normalized_mime = (audio_mime_type or "audio/webm").split(";")[0].strip()
                suffix = mimetypes.guess_extension(normalized_mime) or ".webm"
                with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as tmp_file:
                    tmp_file.write(audio_bytes)
                    tmp_path = Path(tmp_file.name)

                uploaded_file = client.files.upload(
                    file=str(tmp_path),
                    config={"mime_type": normalized_mime},
                )
                # Poll briefly while the Gemini File API finishes audio ingestion
                for _ in range(15):
                    state_name = str(getattr(uploaded_file, "state", "") or "").upper()
                    if "PROCESSING" not in state_name:
                        break
                    time.sleep(1.0)
                    if getattr(uploaded_file, "name", None):
                        uploaded_file = client.files.get(name=uploaded_file.name)

                contents.append(uploaded_file)

            contents.append(prompt)

            finalize_config = types.GenerateContentConfig(
                system_instruction=FINALIZE_SYSTEM_PROMPT,
                response_mime_type="application/json",
                response_schema=_FinalizationLLM,
                temperature=0.2,
                thinking_config=types.ThinkingConfig(
                    thinking_level=self.finalize_thinking_level,
                ),
            )

            try:
                response = client.models.generate_content(
                    model=self.reasoning_model,
                    contents=contents,
                    config=finalize_config,
                )
            except Exception as exc:
                err_text = str(exc).lower()
                if "thinking" in err_text and ("400" in err_text or "invalid" in err_text):
                    logger.warning(
                        "Model '%s' rejected thinking_level=%s (%s); retrying with default.",
                        self.reasoning_model,
                        self.finalize_thinking_level.name,
                        exc,
                    )
                    response = client.models.generate_content(
                        model=self.reasoning_model,
                        contents=contents,
                        config=types.GenerateContentConfig(
                            system_instruction=FINALIZE_SYSTEM_PROMPT,
                            response_mime_type="application/json",
                            response_schema=_FinalizationLLM,
                            temperature=0.2,
                        ),
                    )
                else:
                    raise

            parsed = (
                response.parsed
                if isinstance(response.parsed, _FinalizationLLM)
                else _FinalizationLLM.model_validate_json(response.text or "{}")
            )
        finally:
            if uploaded_file is not None and getattr(uploaded_file, "name", None):
                try:
                    client.files.delete(name=uploaded_file.name)
                except Exception:
                    logger.warning("Failed to delete temporary Gemini uploaded file", exc_info=True)
            if tmp_path is not None and tmp_path.exists():
                try:
                    tmp_path.unlink()
                except OSError:
                    logger.warning("Failed to remove local temp audio file: %s", tmp_path)

        raw_clean = parsed.clean_transcript or list(transcript)
        clean_transcript: list[TranscriptSegment] = []
        for seg in raw_clean:
            sanitized = sanitize_sinhala_english_text(seg.text)
            if sanitized:
                clean_transcript.append(seg.model_copy(update={"text": sanitized}))
        final_title = parsed.title.strip() or title
        markdown_export = build_markdown_report(
            title=final_title,
            facilitator=parsed.facilitator,
            clean_transcript=clean_transcript,
            follow_up_email=parsed.follow_up_email,
        )

        return FinalMeetingReport(
            title=final_title,
            facilitator=parsed.facilitator,
            clean_transcript=clean_transcript,
            follow_up_email=parsed.follow_up_email,
            markdown_export=markdown_export,
        )
