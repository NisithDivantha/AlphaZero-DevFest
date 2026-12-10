"""Probe gemini-3.5-transcribe-live with a real recording (e.g. Sinhala + English speech).

Usage (from backend/):
    uv run python scripts/probe_live.py --diagnose          # connection / model access check
    uv run python scripts/probe_live.py meeting.wav
    uv run python scripts/probe_live.py meeting.wav --lang si-LK --lang en-US
    uv run python scripts/probe_live.py meeting.wav --vocab Kandy --vocab Nimal --mode SMART

Streams the file as 16 kHz PCM in 100 ms chunks at real-time speed and prints every
interim and final transcript with the time it arrived. The first final event is also
dumped in full so we can see which timestamp fields the live API returns.
Compare the output against the same recording run through scripts/probe_transcribe.py.
"""

from __future__ import annotations

import argparse
import asyncio
import os
import subprocess
import sys
import time
from pathlib import Path

from dotenv import load_dotenv
from google import genai
from google.genai import types

MODEL = os.getenv("LIVE_TRANSCRIBE_MODEL", "gemini-3.5-transcribe-live")
SAMPLE_RATE = 16_000
CHUNK_SEC = 0.1
CHUNK_BYTES = int(SAMPLE_RATE * CHUNK_SEC) * 2  # 16-bit mono
TAIL_SEC = 6.0  # keep listening after the audio ends so the last turn can finalize


def decode_to_pcm(path: Path) -> bytes:
    """Decode any audio file to raw 16 kHz mono s16le PCM using ffmpeg."""
    proc = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-i", str(path),
         "-f", "s16le", "-ac", "1", "-ar", str(SAMPLE_RATE), "pipe:1"],
        capture_output=True, check=False,
    )
    if proc.returncode != 0:
        sys.exit(f"ffmpeg failed: {proc.stderr.decode(errors='replace')[-300:]}")
    return proc.stdout


def build_config(
    languages: list[str], vocabulary: list[str], mode: str | None
) -> types.LiveConnectConfig:
    transcription = types.AudioTranscriptionConfig(
        language_codes=languages,
        custom_vocabulary=vocabulary or None,
        mode=mode,
    )
    return types.LiveConnectConfig(
        response_modalities=["TEXT"], input_audio_transcription=transcription
    )


async def stream_audio(session, pcm: bytes) -> None:
    for start in range(0, len(pcm), CHUNK_BYTES):
        await session.send_realtime_input(
            audio=types.Blob(data=pcm[start:start + CHUNK_BYTES], mime_type="audio/pcm;rate=16000")
        )
        await asyncio.sleep(CHUNK_SEC)  # real-time pacing
    await session.send_realtime_input(audio_stream_end=True)


async def print_events(session, t0: float) -> None:
    dumped_final = False
    async for message in session.receive():
        elapsed = time.monotonic() - t0
        if message.go_away:
            print(f"[{elapsed:6.1f}s] GO_AWAY time_left={message.go_away.time_left}")
        content = message.server_content
        if not content:
            continue
        if content.interim_input_transcription:
            text = content.interim_input_transcription.text
            print(f"[{elapsed:6.1f}s] interim: {text}")
        if content.input_transcription:
            tx = content.input_transcription
            print(f"[{elapsed:6.1f}s] FINAL  : {tx.text}")
            if not dumped_final:
                dumped_final = True
                print("          first final, full payload:",
                      tx.model_dump(mode="json", exclude_none=True))


def diagnose(client: genai.Client) -> None:
    """Print what the SDK will connect to and which models this key can stream to."""
    base = getattr(getattr(client._api_client, "_http_options", None), "base_url", None)
    print(f"google-genai {genai.__version__} | vertexai={client.vertexai} | base_url={base}")
    for name in ("GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_GEMINI_BASE_URL", "GOOGLE_API_KEY"):
        if os.getenv(name):
            print(f"  env {name} is set (value hidden)" if "KEY" in name else
                  f"  env {name}={os.getenv(name)}")
    try:
        models = list(client.models.list())
    except Exception as exc:
        print(f"Could not list models: {type(exc).__name__}: {exc}")
        return
    live_capable = sorted(
        m.name for m in models if "bidiGenerateContent" in (m.supported_actions or [])
    )
    print(f"{len(models)} models visible; {len(live_capable)} support live streaming:")
    for name in live_capable:
        print("  ", name, "  <-- requested" if name.endswith(MODEL) else "")
    if not any(n.endswith(MODEL) for n in live_capable):
        print(f"'{MODEL}' is NOT available for live streaming with this key/API version.")
        transcribe = [m.name for m in models if "transcribe" in m.name]
        print("  models containing 'transcribe':", transcribe or "none")


async def main(args: argparse.Namespace) -> None:
    load_dotenv()
    options = types.HttpOptions(api_version=args.api_version) if args.api_version else None
    client = genai.Client(api_key=os.environ["GEMINI_API_KEY"], http_options=options)
    if args.diagnose:
        diagnose(client)
        return
    if args.audio is None:
        sys.exit("Provide an audio file, or use --diagnose.")
    pcm = decode_to_pcm(args.audio)
    print(f"{args.audio.name}: {len(pcm) / (SAMPLE_RATE * 2):.1f}s of audio, model={MODEL}, "
          f"languages={args.lang or 'auto-detect'}, mode={args.mode or 'default'}")
    config = build_config(args.lang, args.vocab, args.mode)
    t0 = time.monotonic()
    async with client.aio.live.connect(model=MODEL, config=config) as session:
        receiver = asyncio.create_task(print_events(session, t0))
        await stream_audio(session, pcm)
        await asyncio.sleep(TAIL_SEC)
        receiver.cancel()
        await asyncio.gather(receiver, return_exceptions=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawTextHelpFormatter
    )
    parser.add_argument("audio", type=Path, nargs="?")
    parser.add_argument("--lang", action="append", default=[], help="BCP-47 hint, repeatable")
    parser.add_argument("--vocab", action="append", default=[], help="custom vocabulary term")
    parser.add_argument("--mode", choices=["VERBATIM", "SMART"], default=None)
    parser.add_argument("--diagnose", action="store_true", help="check model access and exit")
    parser.add_argument("--api-version", default="v1beta", help="API version (default: v1beta)")
    asyncio.run(main(parser.parse_args()))
