Here's the flow in order.

## During the meeting (extension)
1. **Session start:** the extension creates a session on the backend with the title, agenda, keywords and your name. A shared clock starts (`startedAtMs`).
2. **Speaker tracking:** a content script watches Meet's tiles and records `{start, end, [names lit]}` intervals on that clock. These are sent to the backend, and overlaps are kept as multi-name sets.
3. **Audio capture:** the offscreen document records two tracks, the tab audio (all remote people mixed) and your mic (just you). Each track is recorded two ways:
   - **15-second clips** go to the backend for draft live captions. This is still the old flash-lite batch approach, so there's a delay of at least 15 seconds.
   - **A continuous full recording** keeps going the whole time. It notes its own start time on the shared clock.

## When the meeting ends
4. The extension uploads `remote_audio` and `local_audio`, plus each one's start offset, to `/finalize`.

## Backend pipeline
5. **Prepare:** uploads are streamed to temp disk. The DOM timeline is cleaned: your name is removed (your voice isn't in the remote track), and the intervals are sorted and de-overlapped.
6. **Chunk:** ffmpeg converts each track to 16 kHz mono FLAC in 20-minute pieces, with exact offsets from decoded sample counts.
7. **Transcribe:** each chunk goes to `gemini-3.5-transcribe` with diarization. Every segment gets a speaker label and a start and end time. Times are shifted onto the session clock, and labels are scoped per chunk.
8. **Name the speakers (remote track):**
   - It estimates the DOM lag.
   - It counts, per label, how many seconds each name was the only tile lit.
   - A label maps to a name only with at least 3 seconds of evidence and 70% agreement.
   - Otherwise it stays "Speaker N".
   - Segments are tagged `fused`, `dom-only` or `diarization-only`, with a confidence.
   - Moments with several tiles lit are flagged as overlap, not guessed.
9. **Local track:** every segment is attributed to you directly.
10. **Assemble:** both tracks are interleaved by time, local and remote simultaneous speech is flagged, adjacent same-speaker segments are merged, and ids are assigned. If nothing could be transcribed, it falls back to the live draft with a warning.
11. **Consolidate:** windows of 40 segments go to a Gemini model, which returns only corrected text for segments it changed. Speakers and times are untouched. Edits that change numbers, translate, or change length drastically are rejected, and a failed window keeps its original text.
12. **Report:** the final transcript goes to Gemini once more for the summary, decisions, action items, title and follow-up email. Warnings are attached.

## Back in the side panel
13. The report is shown, with a "Transcript notes" card for warnings such as a chunk that couldn't be transcribed.

## Current limits
- Sessions live in server memory, so a restart loses them.
- Finalize is one long HTTP request.
- Whether diarized segments reliably carry timestamps is still unverified, which is why I added the probe script.