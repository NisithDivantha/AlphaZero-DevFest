"""FastAPI entry point for the Bilingual Google Meet AI Facilitator."""

from dotenv import load_dotenv
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

load_dotenv()

app = FastAPI(
    title="Bilingual Google Meet AI Facilitator API",
    version="0.1.0",
    description=(
        "Dual-stream English, Sinhala, and Sinhala-English code-switched "
        "meeting transcription and live AI facilitator backend."
    ),
)

app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"^(chrome-extension://.*|http://localhost(:\d+)?|http://127\.0\.0\.1(:\d+)?)$",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
async def health_check() -> dict[str, str]:
    """Return service health status."""
    return {"status": "ok", "service": "bilingual-meet-facilitator"}
