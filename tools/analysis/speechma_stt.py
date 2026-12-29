"""Speechma Speech-to-Text (STT) transcription tool.

Routes to `POST /stt` on a locally running Speechma FastAPI server and writes
CineForge-compatible transcript JSON output.
"""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

from tools.audio._speechma_client import (
    SPEECHMA_SETUP_OFFER,
    SpeechmaClient,
    SpeechmaError,
    normalize_short_language,
)
from tools.base_tool import (
    BaseTool,
    Determinism,
    ExecutionMode,
    ResourceProfile,
    RetryPolicy,
    ToolResult,
    ToolRuntime,
    ToolStability,
    ToolStatus,
    ToolTier,
)


class SpeechmaSTT(BaseTool):
    name = "speechma_stt"
    version = "1.0.0"
    tier = ToolTier.ANALYZE
    capability = "transcription"
    provider = "speechma"
    stability = ToolStability.BETA
    execution_mode = ExecutionMode.SYNC
    determinism = Determinism.DETERMINISTIC
    runtime = ToolRuntime.API
    cost_per_call = 0.0

    dependencies = []
    setup_offer = SPEECHMA_SETUP_OFFER
    install_instructions = (
        "Start your local Speechma API server (`uvicorn speechma_api:app --host 127.0.0.1 --port 8000`) "
        "and optionally set SPEECHMA_API_URL in .env."
    )
    fallback = "transcriber"
    fallback_tools = ["transcriber", "groq_whisper", "azure_stt", "sarvam_stt"]
    agent_skills = ["speech-to-text"]

    capabilities = [
        "transcription",
        "timestamp_alignment",
        "multilingual",
        "speech_to_text",
    ]
    supports = {
        "word_timestamps": False,
        "segment_timestamps": True,
        "speaker_diarization": False,
        "multilingual": True,
        "offline": False,
    }
    best_for = [
        "zero-key speech-to-text from local audio files or direct URLs via Speechma",
        "quick transcription with optional sentence-level timestamps",
    ]
    not_good_for = [
        "offline transcription without internet access (use local transcriber)",
        "word-level karaoke timestamps (use faster-whisper or groq_whisper)",
    ]

    input_schema = {
        "type": "object",
        "properties": {
            "audio_path": {
                "type": "string",
                "description": "Path to local audio file.",
            },
            "input_path": {
                "type": "string",
                "description": "Alias for audio_path.",
            },
            "audio_url": {
                "type": "string",
                "description": "Direct URL to audio file.",
            },
            "language": {
                "type": "string",
                "default": "en",
                "description": "Language code (e.g. 'en', 'hi', 'bn').",
            },
            "timestamps": {
                "type": "string",
                "enum": ["", "sentence"],
                "default": "",
                "description": "'' for plain text or 'sentence' for sentence timestamps.",
            },
            "output_path": {
                "type": "string",
                "description": "Optional path for transcript JSON output.",
            },
            "output_dir": {
                "type": "string",
                "description": "Optional directory to write transcript JSON artifact.",
            },
        },
    }

    output_schema = {
        "type": "object",
        "properties": {
            "transcript": {"type": "string"},
            "text": {"type": "string"},
            "segments": {"type": "array"},
            "language": {"type": "string"},
        },
    }

    resource_profile = ResourceProfile(
        cpu_cores=1, ram_mb=256, vram_mb=0, disk_mb=50, network_required=True
    )
    retry_policy = RetryPolicy(max_retries=1, backoff_seconds=1.0, retryable_errors=["timeout"])
    idempotency_key_fields = ["audio_path", "audio_url", "language", "timestamps"]
    side_effects = ["calls local Speechma API server", "optionally writes transcript JSON"]
    user_visible_verification = ["Review transcribed text for accuracy"]

    def __init__(self) -> None:
        self._client = SpeechmaClient()

    def get_status(self) -> ToolStatus:
        return ToolStatus.AVAILABLE if self._client.is_available() else ToolStatus.UNAVAILABLE

    def get_info(self) -> dict[str, Any]:
        info = super().get_info()
        info["setup_offer"] = self.setup_offer
        return info

    def estimate_cost(self, inputs: dict[str, Any]) -> float:
        return 0.0

    def execute(self, inputs: dict[str, Any]) -> ToolResult:
        audio_path = inputs.get("audio_path") or inputs.get("input_path")
        audio_url = str(inputs.get("audio_url") or "").strip()
        if not audio_path and not audio_url:
            return ToolResult(
                success=False,
                error="Provide 'audio_path'/'input_path' or 'audio_url'.",
            )
        if not self._client.ensure_available():
            return ToolResult(success=False, error=self._client.unavailable_reason())

        start = time.time()
        lang = normalize_short_language(inputs.get("language"), default="en")
        timestamps = str(inputs.get("timestamps") or "").strip()
        if timestamps not in {"", "sentence"}:
            timestamps = "sentence" if timestamps.lower() in {"true", "1", "yes"} else ""

        try:
            resp_data = self._client.post_form_json(
                "/stt",
                data={
                    "audio_url": audio_url,
                    "language": lang,
                    "timestamps": timestamps,
                },
                file_fields={"audio": str(audio_path)} if audio_path else None,
                timeout=self._client.default_timeout(600),
            )
            text = str(resp_data.get("text") or "").strip()
            payload = {
                "transcript": text,
                "text": text,
                "segments": resp_data.get("segments") or [],
                "word_timestamps": resp_data.get("word_timestamps") or [],
                "language": lang,
                "provider": self.provider,
            }

            artifacts: list[str] = []
            out_path = inputs.get("output_path")
            out_dir = inputs.get("output_dir")
            dest: Path | None = None
            if out_path:
                dest = Path(out_path)
            elif out_dir:
                stem = Path(str(audio_path)).stem if audio_path else "speechma_audio"
                dest = Path(out_dir) / f"{stem}_transcript.json"
            if dest is not None:
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
                artifacts.append(str(dest))
                payload["output_path"] = str(dest)

            return ToolResult(
                success=True,
                data=payload,
                artifacts=artifacts,
                model="speechma-stt",
                cost_usd=0.0,
                duration_seconds=round(time.time() - start, 3),
            )
        except SpeechmaError as exc:
            return ToolResult(success=False, error=str(exc))
        except Exception as exc:
            return ToolResult(success=False, error=f"speechma_stt failed: {exc}")
