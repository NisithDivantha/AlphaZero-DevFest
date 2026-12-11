"""Google Gemini API integration using the official google-genai SDK."""

from __future__ import annotations

import logging
import os
import re
import time

from google import genai
from google.genai import types
from pydantic import BaseModel

from app.models.schemas import (
    AgendaItem,
    AskResponse,
    FacilitatorPulse,
    FinalMeetingReport,
    InsightLanguage,
    TranscriptSegment,
)
from app.services.gemini_errors import is_transient_error

logger = logging.getLogger(__name__)

DEFAULT_API_VERSION = "v1beta"


class _ReportLLM(BaseModel):
    """Structured post-meeting synthesis returned by Gemini (transcript is not rewritten)."""

    title: str
    facilitator: FacilitatorPulse
    follow_up_email: str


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
You are finalizing a bilingual English / Sinhala / code-switched Google Meet session from \
its final, speaker-attributed transcript. Do NOT rewrite the transcript.

TASKS:
1. Produce a comprehensive `facilitator` summary (`executive_summary`, `decisions`, \
`open_questions`, `action_items`, `agenda_updates`, `language_mix`). Preserve every provided \
agenda item's exact `id` and `topic`. Attribute action-item owners using the exact speaker \
names in the transcript; speakers named "Speaker N" are unidentified, so use "Unassigned" \
when the owner cannot be determined from what was said.
2. Provide a concise `title` for the meeting.
3. Draft a polished, ready-to-send `follow_up_email` summarizing key decisions, open \
questions, and action items with owners and deadlines.
NEVER translate Sinhala to English. Preserve Sinhala in Sinhala Unicode script.
"""


_DISALLOWED_SCRIPT_RE = re.compile(
    r"[^\u0009\u000A\u000D\u0020-\u007E\u00A0-\u00FF\u0D80-\u0DFF\u2000-\u206F]"
)


def contains_foreign_script(text: str) -> bool:
    """True if any character belongs to a script other than Sinhala, Latin or punctuation."""
    return _DISALLOWED_SCRIPT_RE.search(text) is not None


def drop_if_mostly_foreign_script(text: str) -> str:
    """Non-destructive guard for ASR output.

    Returns the stripped text unchanged, or "" when 40% or more of its characters are in
    other scripts (a hallucinated utterance). Stray characters inside otherwise good text are
    kept on purpose: deleting them turns words into non-words, whereas the consolidation
    step can repair a visible glitch using context.
    """
    stripped = text.strip()
    non_ws = [ch for ch in stripped if not ch.isspace()]
    if not non_ws:
        return ""
    foreign = sum(1 for ch in non_ws if _DISALLOWED_SCRIPT_RE.match(ch))
    return "" if foreign / len(non_ws) >= 0.7 else stripped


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
        self.final_report_model = (
            final_report_model
            or os.getenv("FINAL_REPORT_MODEL", "").strip()
            or "gemini-3.5-flash-lite"
        )
        self.fallback_reasoning_model = (
            fallback_reasoning_model
            if fallback_reasoning_model is not None
            else (os.getenv("FALLBACK_REASONING_MODEL", "").strip() or "gemini-3.5-flash-lite")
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
        self._model_cooldown_until: dict[str, float] = {}

    def get_client(self) -> genai.Client:
        if self._client is not None:
            return self._client
        key = self.api_key or os.getenv("GEMINI_API_KEY", "").strip()
        if not key:
            raise RuntimeError(
                "GEMINI_API_KEY is not configured. Add it to backend/.env before calling Gemini."
            )
        # The SDK defaults to API version "v1", which does not expose the transcribe and live
        # models or the audio_transcription_config field; those exist only under "v1beta".
        version = os.getenv("GEMINI_API_VERSION", "").strip() or DEFAULT_API_VERSION
        # Disable the SDK's hidden 5x internal tenacity retry storm on 429/503:
        # on a 5 RPM Free Tier model (e.g. gemini-4-hydrogen), 5 internal retries burn the
        # entire minute's quota in a single call before our fallback logic even runs.
        self._client = genai.Client(
            api_key=key,
            http_options=types.HttpOptions(
                api_version=version,
                retry_options=types.HttpRetryOptions(attempts=1),
            ),
        )
        return self._client

    def _generate_with_thinking(
        self,
        *,
        model: str,
        contents: str,
        system_instruction: str,
        response_schema: type[BaseModel],
        temperature: float,
        thinking_level: types.ThinkingLevel | None,
    ) -> types.GenerateContentResponse:
        client = self.get_client()
        def _call(
            target_model: str, level: types.ThinkingLevel | None
        ) -> types.GenerateContentResponse:
            kwargs: dict[str, object] = {
                "system_instruction": system_instruction,
                "response_mime_type": "application/json",
                "response_schema": response_schema,
                "temperature": temperature,
            }
            if level is not None:
                kwargs["thinking_config"] = types.ThinkingConfig(thinking_level=level)
            try:
                return client.models.generate_content(
                    model=target_model,
                    contents=contents,
                    config=types.GenerateContentConfig(**kwargs),  # type: ignore[arg-type]
                )
            except Exception as exc:
                err_text = str(exc).lower()
                if level is not None and "thinking" in err_text and (
                    "400" in err_text or "invalid" in err_text or "unsupported" in err_text
                ):
                    logger.warning(
                        "Model '%s' rejected thinking_level=%s (%s); retrying with default.",
                        target_model,
                        level.name,
                        exc,
                    )
                    kwargs.pop("thinking_config", None)
                    return client.models.generate_content(
                        model=target_model,
                        contents=contents,
                        config=types.GenerateContentConfig(**kwargs),  # type: ignore[arg-type]
                    )
                raise

        fallback = self.fallback_reasoning_model
        now = time.monotonic()
        if fallback and fallback != model and now < self._model_cooldown_until.get(model, 0.0):
            logger.info(
                "Model '%s' is in rate-limit/503 cooldown; using fallback '%s'.",
                model,
                fallback,
            )
            return _call(fallback, thinking_level)

        try:
            return _call(model, thinking_level)
        except Exception as exc:
            if fallback and fallback != model and is_transient_error(exc):
                self._model_cooldown_until[model] = time.monotonic() + 60.0
                logger.warning(
                    "Model '%s' unavailable/rate-limited (%s); cooling down 60s and falling back "
                    "to '%s'.",
                    model,
                    type(exc).__name__,
                    fallback,
                )
                return _call(fallback, thinking_level)
            raise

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

        response = self._generate_with_thinking(
            model=self.reasoning_model,
            contents=prompt,
            system_instruction=FACILITATOR_SYSTEM_PROMPT,
            response_schema=FacilitatorPulse,
            temperature=0.2,
            thinking_level=self.facilitator_thinking_level,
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

        response = self._generate_with_thinking(
            model=self.reasoning_model,
            contents=prompt,
            system_instruction=QA_SYSTEM_PROMPT,
            response_schema=AskResponse,
            temperature=0.2,
            thinking_level=self.fast_thinking_level,
        )

        return (
            response.parsed
            if isinstance(response.parsed, AskResponse)
            else AskResponse.model_validate_json(response.text or "{}")
        )

    def generate_structured[T: BaseModel](
        self,
        *,
        system: str,
        prompt: str,
        schema: type[T],
        model: str | None = None,
        temperature: float = 0.1,
        thinking_level: types.ThinkingLevel | None = None,
    ) -> T:
        """Run a text prompt on a reasoning model and return a validated ``schema`` instance."""
        response = self._generate_with_thinking(
            model=model or self.reasoning_model,
            contents=prompt,
            system_instruction=system,
            response_schema=schema,
            temperature=temperature,
            thinking_level=thinking_level or self.fast_thinking_level,
        )
        if isinstance(response.parsed, schema):
            return response.parsed
        return schema.model_validate_json(response.text or "{}")

    def generate_final_report(
        self,
        *,
        title: str,
        transcript: list[TranscriptSegment],
        live_transcript: list[TranscriptSegment] | None = None,
        agenda: list[AgendaItem],
        keywords: list[str],
        output_language: InsightLanguage = "Bilingual",
        warnings: list[str] | None = None,
    ) -> FinalMeetingReport:
        """Build the facilitator summary, follow-up email and Markdown for a final transcript."""
        agenda_lines = (
            "\n".join(f"- id={item.id} | topic={item.topic}" for item in agenda)
            if agenda
            else "(No pre-set agenda items)"
        )
        keywords_text = ", ".join(keywords) if keywords else "(none)"
        prompt = (
            f"Meeting title: {title}\n"
            f"Output language preference: {output_language}. "
            f"{_language_directive(output_language)}\n"
            f"Custom keywords / participant names: {keywords_text}\n\n"
            f"Agenda:\n{agenda_lines}\n\n"
            f"Final transcript:\n{_format_transcript_for_prompt(transcript)}\n\n"
            "Produce the meeting report JSON."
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
        final_title = parsed.title.strip() or title
        return FinalMeetingReport(
            title=final_title,
            facilitator=parsed.facilitator,
            clean_transcript=transcript,
            live_transcript=list(live_transcript or []),
            follow_up_email=parsed.follow_up_email,
            markdown_export=build_markdown_report(
                title=final_title,
                facilitator=parsed.facilitator,
                clean_transcript=transcript,
                follow_up_email=parsed.follow_up_email,
            ),
            warnings=list(warnings or []),
        )
