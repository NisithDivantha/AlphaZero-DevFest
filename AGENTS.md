# AGENTS.md

## Project Overview
Bilingual Google Meet AI Facilitator built as a Chrome Extension (Manifest V3, React + Vite + TypeScript) backed by a Python FastAPI server managed with `uv` and powered by the Google Gemini API (`google-genai`). It transcribes English, Sinhala, and intra-sentence Sinhala–English code-switched meetings, tracks real speaker names and overlapping speech, and provides live Facilitator insights (agenda tracking, decisions, open questions, action items, and Singlish/Sinhala/English Q&A).

## Repository Structure
- `backend/` — Python 3.12+ FastAPI service managed strictly with `uv` (`pyproject.toml`, `uv.lock`, `.python-version`), Pydantic v2 schemas, session manager, and Gemini API integration (`app/services/gemini_service.py`).
- `extension/` — Chrome Extension (Manifest V3) built with React, TypeScript, Vite, and `@crxjs/vite-plugin`.
  - `src/background/` — MV3 service worker (`tabCapture`, offscreen lifecycle, message routing).
  - `src/content/` — Google Meet DOM active-speaker & overlap observer.
  - `src/offscreen/` — Dual-stream audio capture & chunking (local mic + remote tab kept separate).
  - `src/sidepanel/` — React Side Panel UI styled with Material Design 3.
  - `src/shared/` — Shared TypeScript discriminated-union message contracts and API types.

## Backend Environment Rules (`uv`)
1. **Use `uv` Exclusively:** NEVER use `pip`, `pip-tools`, `venv`, `conda`, or `requirements.txt` inside `backend/`.
2. **Project Initialization:** Initialize `backend/` as an unpackaged app project using `uv init --no-package --python 3.12` so `pyproject.toml` and `.python-version` are tracked cleanly.
3. **Dependency Management:**
   - Runtime dependencies: `uv add <package>`
   - Dev/test dependencies (stored in PEP 735 `[dependency-groups]`): `uv add --dev <package>`
   - Always commit `pyproject.toml`, `uv.lock`, and `.python-version`; keep `.venv/` gitignored.
4. **Command Execution:** Always execute Python tools and servers through `uv run` inside `backend/`:
   - Dev server: `uv run fastapi dev app/main.py` (or `uv run uvicorn app.main:app --reload`)
   - Tests: `uv run pytest`
   - Linting/Formatting: `uv run ruff check .`

## Critical Architectural Rules
1. **No Mono Mixing:** NEVER merge the local user microphone and the Google Meet tab audio into a single mono track. Keep them as two independent parallel `MediaRecorder` streams (`track: "local"` and `track: "remote"`) so local/remote speech overlaps never collide acoustically.
2. **Audio Playback Loopback:** In `offscreen.ts`, always route the captured Google Meet tab stream to `audioContext.destination` so the user continues hearing the call.
3. **CRXJS Offscreen Entry:** Because `offscreen.html` is not declared in `manifest.json`, ALWAYS include `src/offscreen/offscreen.html` in `extension/vite.config.ts` under `build.rollupOptions.input`.
4. **API Key Isolation:** Never call the Gemini API directly from the Chrome extension or store `GEMINI_API_KEY` in `extension/`. All Gemini SDK calls live strictly inside `backend/app/services/gemini_service.py`.
5. **MV3 CSP Compliance:** Never load external scripts, inline scripts, or external font CDN `<link>` tags inside extension HTML pages. Bundle all fonts and icons locally via npm/Vite.
6. **Code-Switching Fidelity:** Never translate Sinhala to English during transcription. Preserve Sinhala words in Sinhala Unicode script and English technical terms in English script verbatim.
7. **Typed Messaging:** All Chrome runtime messages across `sidepanel`, `background`, `offscreen`, and `content` must use strict TypeScript discriminated unions defined in `extension/src/shared/messages.ts`.

## Design System Rules (Google Material Design 3)
Match the visual language of Google Meet and Google Workspace:
- **Typography:** Self-host and import `@fontsource-variable/google-sans-flex` as the primary typeface, paired with `@fontsource-variable/noto-sans-sinhala` as the Sinhala Unicode fallback:
  `font-family: 'Google Sans Flex Variable', 'Noto Sans Sinhala Variable', sans-serif;`
- **Color System:** Use Material Design 3 semantic CSS custom properties (`--md-sys-color-*`) for both Light and Dark themes (defaulting to Google Meet Dark `#131314` / `#1E1F20` surfaces with a user toggle for Light `#F8F9FA` / `#FFFFFF`). Use Google Blue (`#0B57D0` light / `#A8C7FA` dark) as `--md-sys-color-primary`.
- **Elevation & Surfaces:** Use M3 tone-based surface containers (`--md-sys-color-surface-container-lowest` through `--md-sys-color-surface-container-highest`) instead of heavy CSS drop shadows.
- **Components & Shape:** Use pill-shaped buttons and chips (`border-radius: 9999px`), M3 large card corners (`16px`–`24px`), subtle 1px `--md-sys-color-outline-variant` borders where needed, M3 state layers (8% hover, 12% active/focus), and Material Symbols icons bundled locally.
- **No Unapproved Styling:** Avoid neon gradients, generic Bootstrap/SaaS shadows, or hardcoded hex colors inside components—always reference `--md-sys-*` tokens.

## Code Quality & Verification
Before finishing any task or committing changes:
- **Backend (`backend/`):** Run `uv run ruff check .` and `uv run pytest`, and confirm the server boots cleanly with `uv run fastapi dev app/main.py`.
- **Extension (`extension/`):** Run `npm run typecheck` (`tsc --noEmit`) and `npm run build`, confirming `dist/manifest.json` and `dist/src/offscreen/offscreen.html` exist with zero TypeScript or bundler errors.

## Git Commit Convention (`action: message`)
Every commit MUST strictly follow the format `<action>: <short imperative message>`:
- **Allowed actions:**
  - `feat` — new user-facing feature or endpoint
  - `fix` — bug fix
  - `refactor` — structural code change with no behavior change
  - `style` — M3 design tokens, CSS, layout, or formatting changes
  - `docs` — documentation (`README.md`, `AGENTS.md`, comments)
  - `chore` — dependencies, build config, tooling, scaffolding
  - `test` — adding or updating tests
- **Rules:**
  - Lowercase action and message, imperative mood, max 72 characters, no trailing period.
  - Make one atomic commit per logical milestone. Do not batch unrelated changes.
- **Examples:**
  - `chore: scaffold uv fastapi backend and react vite crxjs extension`
  - `style: add material design 3 color tokens and google sans flex fonts`
  - `feat: implement dual-stream audio capture in mv3 offscreen document`
  - `fix: preserve tab audio playback loopback during recording`