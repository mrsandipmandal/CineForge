"""Speechma Voice Changer (speech-to-speech voice conversion) tool.

Routes to `POST /changer` on a locally running Speechma FastAPI server.
"""

from __future__ import annotations

import time
from typing import Any

from tools.audio._speechma_client import (
    SPEECHMA_SETUP_OFFER,
    SpeechmaClient,
    SpeechmaError,
    normalize_voice_language,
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


class SpeechmaVoiceChanger(BaseTool):
    name = "speechma_voice_changer"
    version = "1.0.0"
    tier = ToolTier.VOICE
    capability = "voice_conversion"
    provider = "speechma"
    stability = ToolStability.BETA
    execution_mode = ExecutionMode.SYNC
    determinism = Determinism.STOCHASTIC
    runtime = ToolRuntime.API
    cost_per_call = 0.0

    dependencies = []
    setup_offer = SPEECHMA_SETUP_OFFER
    install_instructions = (
        "Start your local Speechma API server (`uvicorn speechma_api:app --host 127.0.0.1 --port 8000`) "
        "and optionally set SPEECHMA_API_URL in .env."
    )
    fallback = "heygen_voice_convert"
    fallback_tools = ["heygen_voice_convert"]
    agent_skills = ["text-to-speech"]

    capabilities = ["speech_to_speech", "voice_conversion", "multilingual"]
    supports = {
        "voice_cloning": True,
        "multilingual": True,
        "offline": False,
        "native_audio": True,
    }
    best_for = [
        "converting an existing recording into a target speaker's voice at zero API cost",
        "accepting local audio files or direct URLs for source and target voices",
    ]
    not_good_for = [
        "offline conversion without internet access",
    ]

    input_schema = {
        "type": "object",
        "properties": {
            "source_path": {
                "type": "string",
                "description": "Path to source audio file to convert.",
            },
            "audio_path": {
                "type": "string",
                "description": "Alias for source_path.",
            },
            "source_url": {
                "type": "string",
                "description": "Direct URL to source audio.",
            },
            "audio_url": {
                "type": "string",
                "description": "Alias for source_url.",
            },
            "target_sample_path": {
                "type": "string",
                "description": "Path to 5-30s target voice sample.",
            },
            "target_path": {
                "type": "string",
                "description": "Alias for target_sample_path.",
            },
            "target_url": {
                "type": "string",
                "description": "Direct URL to target voice sample.",
            },
            "language": {
                "type": "string",
                "default": "english",
                "description": "Language name or code (e.g. english, hindi, en-US).",
            },
            "language_code": {
                "type": "string",
                "description": "Alias for language.",
            },
            "output_path": {
                "type": "string",
                "description": "Destination MP3 path (default: speechma_changed_voice.mp3).",
            },
        },
    }

    resource_profile = ResourceProfile(
        cpu_cores=1, ram_mb=256, vram_mb=0, disk_mb=50, network_required=True
    )
    retry_policy = RetryPolicy(max_retries=1, backoff_seconds=1.0, retryable_errors=["timeout"])
    idempotency_key_fields = [
        "source_path",
        "source_url",
        "target_sample_path",
        "target_url",
        "language",
    ]
    side_effects = ["writes MP3 audio file to output_path", "calls local Speechma API server"]
    user_visible_verification = ["Listen to converted audio for speaker match and intelligibility"]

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
        source_path = inputs.get("source_path") or inputs.get("audio_path")
        source_url = str(inputs.get("source_url") or inputs.get("audio_url") or "").strip()
        target_path = inputs.get("target_sample_path") or inputs.get("target_path")
        target_url = str(inputs.get("target_url") or "").strip()

        if not source_path and not source_url:
            return ToolResult(
                success=False,
                error="Provide 'source_path'/'audio_path' or 'source_url'/'audio_url'.",
            )
        if not target_path and not target_url:
            return ToolResult(
                success=False,
                error="Provide 'target_sample_path'/'target_path' or 'target_url'.",
            )
        if not self._client.ensure_available():
            return ToolResult(success=False, error=self._client.unavailable_reason())

        start = time.time()
        lang = normalize_voice_language(inputs.get("language") or inputs.get("language_code"))
        file_fields: dict[str, str] = {}
        if source_path:
            file_fields["source"] = str(source_path)
        if target_path:
            file_fields["target_sample"] = str(target_path)

        try:
            audio_bytes = self._client.post_form_audio(
                "/changer",
                data={
                    "source_url": source_url,
                    "target_url": target_url,
                    "language": lang,
                },
                file_fields=file_fields or None,
                timeout=self._client.default_timeout(600),
            )
            dest = self._client.write_audio_file(
                audio_bytes, inputs.get("output_path"), "speechma_changed_voice.mp3"
            )
            return ToolResult(
                success=True,
                data={
                    "output_path": str(dest),
                    "provider": self.provider,
                    "language": lang,
                    "duration_ms": round((time.time() - start) * 1000, 1),
                },
                artifacts=[str(dest)],
                model="speechma-changer",
                cost_usd=0.0,
                duration_seconds=round(time.time() - start, 3),
            )
        except SpeechmaError as exc:
            return ToolResult(success=False, error=str(exc))
        except Exception as exc:
            return ToolResult(success=False, error=f"speechma_voice_changer failed: {exc}")
