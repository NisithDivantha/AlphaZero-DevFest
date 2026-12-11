"""Probe gemini-3.5-transcribe on a real audio file: what does this API key actually accept?

Usage (from backend/):  uv run python scripts/probe_transcribe.py path/to/audio.flac
        uv run python scripts/probe_transcribe.py audio.flac diarization_words_lang   # one step

Runs a ladder of requests, from the plain call in the docs up to diarization with word
timestamps, and prints OK or the server's error for each step, so we can tell "no access to
the model" apart from "this one option is rejected". Successful responses are saved next
to the audio file as probe_<step>.json so we can inspect the real response shape.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

from dotenv import load_dotenv
from google import genai
from google.genai import errors, types

MODEL = os.getenv("FINAL_TRANSCRIBE_MODEL", "gemini-3.5-transcribe")
# The SDK defaults to "v1", where these models are not available; they need "v1beta".
API_VERSION = os.getenv("GEMINI_API_VERSION", "v1beta")

# (step name, AudioTranscriptionConfig kwargs or None for "no config at all")
STEPS: list[tuple[str, dict | None]] = [
    ("plain", None),
    ("auto_language", {"language_codes": []}),
    ("diarization", {"diarization": True}),
    ("word_timestamps", {"word_timestamp": True}),
    ("diarization_words", {"diarization": True, "word_timestamp": True}),
    # Explicit language hints may stop the stray foreign-script characters seen with auto-detect.
    ("lang_hints", {"language_codes": ["si-LK", "en-US"]}),
    ("diarization_lang_hints", {"diarization": True, "language_codes": ["si-LK", "en-US"]}),
    ("diarization_words_lang", {
        "diarization": True, "word_timestamp": True, "language_codes": ["si-LK", "en-US"],
    }),
]
PAYLOAD_STEPS = ("diarization", "diarization_words", "diarization_words_lang")


def describe_model(client: genai.Client) -> None:
    try:
        model = client.models.get(model=MODEL)
        print(f"model '{MODEL}': found | actions={model.supported_actions} | "
              f"version={getattr(model, 'version', None)}")
    except Exception as exc:
        print(f"model '{MODEL}': NOT retrievable with this key -> {type(exc).__name__}: "
              f"{str(exc)[:200]}")


def run_step(client: genai.Client, uploaded, name: str, kwargs: dict | None, out_dir: Path):
    config = None
    if kwargs is not None:
        config = types.GenerateContentConfig(
            audio_transcription_config=types.AudioTranscriptionConfig(**kwargs)
        )
    try:
        response = client.models.generate_content(model=MODEL, contents=[uploaded], config=config)
    except errors.APIError as exc:
        print(f"  [{name:<18}] FAILED {exc.code}: {str(exc.message)[:230]}")
        return
    parts = response.parts or []
    transcribed = [p for p in parts if p.audio_transcription]
    with_offsets = sum(
        1 for p in transcribed
        if p.audio_transcription.start_offset and p.audio_transcription.end_offset
    )
    labels = {p.audio_transcription.speaker_label for p in transcribed}
    print(f"  [{name:<18}] OK  parts={len(parts)} annotated={len(transcribed)} "
          f"segment_offsets={with_offsets} labels={labels or '-'}")
    print(f"  {'':<20} text: {(response.text or '')[:140]!r}")
    if name in PAYLOAD_STEPS and transcribed:
        # Show the real shape (where do the timestamps live?) without opening the JSON file.
        payload = transcribed[0].audio_transcription.model_dump(mode="json", exclude_none=True)
        text = json.dumps(payload, ensure_ascii=False)
        print(f"  {'':<20} first part payload: {text[:700]}{'...' if len(text) > 700 else ''}")
        dumped = response.model_dump(mode="json", exclude_none=True)
        extra = [k for k in dumped if k != "candidates"]
        print(f"  {'':<20} other response keys: {extra}")
    out = out_dir / f"probe_{name}.json"
    out.write_text(response.model_dump_json(indent=2, exclude_none=True), encoding="utf-8")


def main(path: Path, only: set[str] | None = None) -> None:
    load_dotenv()
    client = genai.Client(
        api_key=os.environ["GEMINI_API_KEY"],
        http_options=types.HttpOptions(api_version=API_VERSION),
    )
    print(f"google-genai {genai.__version__} | api_version={API_VERSION}")
    describe_model(client)
    uploaded = client.files.upload(file=str(path))
    try:
        for name, kwargs in STEPS:
            if only is None or name in only:
                run_step(client, uploaded, name, kwargs, path.parent)
    finally:
        client.files.delete(name=uploaded.name)


if __name__ == "__main__":
    if len(sys.argv) not in (2, 3):
        sys.exit(__doc__)
    steps = set(sys.argv[2].split(",")) if len(sys.argv) == 3 else None
    unknown = (steps or set()) - {name for name, _ in STEPS}
    if unknown:
        sys.exit(f"Unknown step(s): {sorted(unknown)}. Available: {[n for n, _ in STEPS]}")
    main(Path(sys.argv[1]), steps)
