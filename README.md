# Bilingual Google Meet AI Facilitator (English · සිංහල · Code-Switched)

A Google Material Design 3 Chrome Extension (Manifest V3) backed by a Python FastAPI (`uv`) service powered by the **Google Gemini API**. Built for Sri Lankan and multilingual teams who naturally switch between **English**, **Sinhala Unicode**, and **intra-sentence Sinhala–English code-switching** inside Google Meet.

## Highlights

- **Zero-Translation Code-Switched Transcription:** Preserves Sinhala words in native Sinhala Unicode script (`අපි backend deployment එක Friday push කරමු`) alongside verbatim English technical terms.
- **Dual-Stream Audio Architecture (No Mono Mixing):** Captures the local user microphone (`track: "local"`) and the Google Meet remote tab (`track: "remote"`) as two independent `MediaRecorder` loops while preserving tab audio loopback (`audioContext.destination`) so you continue hearing the call normally.
- **Google Meet DOM Active-Speaker & Overlap Detection:** Combines a `MutationObserver` + 250ms DOM sampler to attribute remote utterances to real participant names and flag simultaneous interruptions with M3 `Overlap` chips.
- **Live Facilitator Pulse:** Auto-refreshes every 60 seconds with an interactive **Agenda Tracker**, **Decisions**, **Open Questions**, **Action Items** (owner + deadline assist chips), and **Executive Summary** in `English`, `Sinhala`, or `Bilingual`.
- **Ask Meeting (English / සිංහල / Singlish):** Ask *"Action items monawada?"* or *"Catch me up"* for transcript-grounded answers with timestamped citations.
- **Upload Demo Audio Mode:** Test the full Gemini File API finalization workflow with any `.mp3` / `.webm` / `.wav` recording directly from the Side Panel without joining a live call.

---

## Architecture

```mermaid
flowchart LR
    MeetTab["Google Meet Tab (DOM Active-Speaker Observer)"] -->|2s SpeakerInterval batches| SW["MV3 Service Worker"]
    SW -->|chrome.tabCapture streamId| Offscreen["MV3 Offscreen Document"]
    Offscreen -->|"Remote Track (15s WebM chunks + AudioContext Loopback)"| API["FastAPI Backend (uv)"]
    Offscreen -->|"Local Mic Track (Independent 15s WebM chunks)"| API
    SW -->|POST /speaker-events| API
    SidePanel["React M3 Side Panel (Google Sans Flex + Noto Sans Sinhala)"] <-->|Typed Discriminated Unions| SW
    SidePanel -->|Pulse, Ask, Upload Demo Audio| API
    API -->|"Chunk Transcription"| Transcribe["Gemini 3.5 Transcribe"]
    API -->|"Facilitator Pulse, Singlish Q&A, Finalization"| Reasoning["Gemini 4 Hydrogen"]
    API -->|"Full-Session & Demo Audio Upload"| FileAPI["Gemini File API"]
```

---

## Google AI Products Used

- **Gemini API (`google-genai` SDK):** Server-side structured JSON generation and multimodal audio understanding.
- **Gemini 3.5 Transcribe (`TRANSCRIBE_MODEL=gemini-3.5-transcribe`):** Low-latency 15-second bilingual Sinhala–English code-switched audio transcription.
- **Gemini 4 Hydrogen (`REASONING_MODEL=gemini-4-hydrogen`):** Structured `FacilitatorPulse` synthesis, grounded English/Sinhala/Singlish Q&A with citations, and post-meeting report + follow-up email drafting.
- **Gemini File API (`client.files.upload`):** Full-meeting and demo audio upload for post-call speaker-aligned finalization.

---

## Quickstart

### 1. Backend Setup (`uv` + FastAPI)

Requires [uv](https://docs.astral.sh/uv/) and Python 3.12+.

```bash
cd backend
cp .env.example .env
# Add your GEMINI_API_KEY inside backend/.env

uv sync
uv run fastapi dev app/main.py
```

The API boots at `http://localhost:8000` (health check: `GET http://localhost:8000/health`).

Run backend linting and tests:

```bash
cd backend
uv run ruff check .
uv run pytest
```

### 2. Chrome Extension Setup (React + Vite + CRXJS)

Requires Node.js 20+.

```bash
cd extension
npm install
npm run typecheck
npm run build
```

Load the compiled extension into Chrome:
1. Open `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** and select `extension/dist`
4. Click the extension toolbar icon on a Google Meet tab (`https://meet.google.com/*`) to open the **Meet AI Facilitator** Side Panel.

---

## 3-Minute DevFest Demo Script

1. **0:00 – 0:35 · Setup & Material Design 3 Side Panel**
   - Open Google Meet in Dark Mode and click the extension icon to open the Side Panel.
   - Show the Google Meet Dark M3 theme (`Google Sans Flex` + `Noto Sans Sinhala`), toggle Light/Dark mode, and expand **Meeting Setup** to add 2 agenda items (`Release timeline`, `Demo polish`) plus keywords (`DevFest, Cloud Run, Kavindi, Kasun`).
2. **0:35 – 1:35 · Live Code-Switched Transcription & Overlap Tracking**
   - Click **Start Facilitator** (or click **Upload Demo** with a pre-recorded bilingual `.mp3`/`.webm` clip if live venue audio is noisy).
   - Speak a natural Sinhala–English code-switched sentence (e.g., *"අපි backend deployment එක Friday 5 PM වලට push කරමු, Cloud Run staging check කරලා"*).
   - Point out how `You` is highlighted in M3 Primary Container, Sinhala stays in clean Unicode script without translation, and overlapping remote speakers surface with an M3 Tertiary `Overlap` chip.
3. **1:35 – 2:20 · Live Facilitator Pulse & Language Switching**
   - Switch to the **Facilitator** tab and toggle Insight Language between `Bilingual`, `Sinhala`, and `English`, clicking **Refresh Pulse**.
   - Highlight auto-checked **Agenda Tracker** items, resolved **Decisions** vs. **Open Questions**, and **Action Items** with Owner & Deadline chips.
4. **2:20 – 3:00 · Singlish Q&A & Post-Meeting Finalization**
   - Open **Ask Meeting** and tap the quick chip *"Action items monawada?"* — show the grounded answer with timestamped transcript citations.
   - Click **Stop & Finalize** (via Gemini File API), then copy the ready-to-send **Follow-up Email** or download the `.md` meeting report from the sticky export bar.
