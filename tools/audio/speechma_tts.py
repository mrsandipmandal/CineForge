"""Speechma TTS, Voice Cloning, and Voice Design provider tool.

Routes to a locally running Speechma FastAPI server (`speechma_api:app`)
supporting:
  - Standard TTS (`POST /tts`)
  - Zero-shot Voice Cloning (`POST /clone`) from audio sample or URL
  - Text-described Voice Design (`POST /design`)
"""

from __future__ import annotations

import time
from typing import Any, Optional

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

DEFAULT_SPEECHMA_VOICE = "Karan"


def _resolve_default_voice(voice: Optional[str], language_code: Optional[str]) -> str:
    if voice:
        return str(voice).strip()
    lang = (language_code or "").strip().lower()
    if lang.startswith("hi"):
        return "Swara"
    return DEFAULT_SPEECHMA_VOICE


class SpeechmaTTS(BaseTool):
    name = "speechma_tts"
    version = "1.0.0"
    tier = ToolTier.VOICE
    capability = "tts"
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
        "and optionally set SPEECHMA_API_URL in .env (default http://127.0.0.1:8000)."
    )
    fallback = "piper_tts"
    fallback_tools = ["piper_tts", "kokoro_tts", "openaifm_tts"]
    agent_skills = ["text-to-speech"]

    capabilities = [
        "text_to_speech",
        "voice_cloning",
        "voice_design",
        "voice_selection",
        "multilingual",
    ]
    supports = {
        "voice_cloning": True,
        "voice_design": True,
        "multilingual": True,
        "offline": False,
        "native_audio": True,
    }
    best_for = [
        "free multi-voice TTS via local Speechma server (Karan, Madhur, Swara, etc.)",
        "zero-shot voice cloning from a 5-30s sample file or URL",
        "generating custom voices from natural-language descriptions",
    ]
    not_good_for = [
        "offline synthesis without internet access",
        "ultra-low-latency streaming (server-side generation can take 10-180s)",
    ]

    input_schema = {
        "type": "object",
        "required": ["text"],
        "properties": {
            "text": {
                "type": "string",
                "description": "Text to synthesize (max 2000 characters for standard /tts).",
            },
            "operation": {
                "type": "string",
                "enum": ["auto", "tts", "clone", "design"],
                "default": "auto",
                "description": (
                    "Synthesis mode: 'tts' (/tts), 'clone' (/clone), 'design' (/design), "
                    "or 'auto' (routes to clone when reference_audio/sample_url is given, "
                    "design when voice_description/description is given, else tts)."
                ),
            },
            "voice": {
                "type": "string",
                "default": DEFAULT_SPEECHMA_VOICE,
                "description": "Speechma voice name for /tts (e.g. Karan, Madhur, Swara).",
            },
            "voice_id": {
                "type": "string",
                "description": "Alias for voice.",
            },
            "reference_audio": {
                "type": "string",
                "description": "Local 5-30s voice sample path for /clone.",
            },
            "ref_audio": {
                "type": "string",
                "description": "Alias for reference_audio.",
            },
            "sample_path": {
                "type": "string",
                "description": "Alias for reference_audio.",
            },
            "sample_url": {
                "type": "string",
                "description": "Direct URL to a 5-30s voice sample for /clone.",
            },
            "voice_description": {
                "type": "string",
                "description": "Natural-language voice description for /design.",
            },
            "description": {
                "type": "string",
                "description": "Alias for voice_description.",
            },
            "language": {
                "type": "string",
                "description": "Language name or code (e.g. english, hindi, en-US, hi-IN).",
            },
            "language_code": {
                "type": "string",
                "description": "Alias for language.",
            },
            "speed": {
                "type": ["number", "string"],
                "default": "1",
                "description": "Speaking speed for /clone (e.g. '1', '1.2').",
            },
            "output_path": {
                "type": "string",
                "description": "Destination MP3 path (default: speechma_tts_output.mp3).",
            },
        },
    }

    resource_profile = ResourceProfile(
        cpu_cores=1, ram_mb=256, vram_mb=0, disk_mb=50, network_required=True
    )
    retry_policy = RetryPolicy(max_retries=1, backoff_seconds=1.0, retryable_errors=["timeout"])
    idempotency_key_fields = [
        "text",
        "operation",
        "voice",
        "reference_audio",
        "sample_url",
        "voice_description",
        "language",
        "speed",
    ]
    side_effects = ["writes MP3 audio file to output_path", "calls local Speechma API server"]
    user_visible_verification = ["Listen to generated audio for voice quality and pronunciation"]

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

    def _resolve_operation(self, inputs: dict[str, Any]) -> str:
        op = str(inputs.get("operation") or "auto").strip().lower()
        if op in {"tts", "clone", "design"}:
            return op
        if op != "auto":
            raise SpeechmaError(f"Unsupported operation '{op}'. Expected auto, tts, clone, or design.")
        if any(inputs.get(k) for k in ("reference_audio", "ref_audio", "sample_path", "sample_url")):
            return "clone"
        if any(inputs.get(k) for k in ("voice_description", "description")):
            return "design"
        return "tts"

    def execute(self, inputs: dict[str, Any]) -> ToolResult:
        text = str(inputs.get("text") or "").strip()
        if not text:
            return ToolResult(success=False, error="Parameter 'text' is required.")

        if not self._client.ensure_available():
            return ToolResult(success=False, error=self._client.unavailable_reason())

        start = time.time()
        try:
            op = self._resolve_operation(inputs)
            lang = normalize_voice_language(inputs.get("language") or inputs.get("language_code"))
            output_path = inputs.get("output_path")

            if op == "clone":
                sample_path = (
                    inputs.get("reference_audio")
                    or inputs.get("ref_audio")
                    or inputs.get("sample_path")
                )
                sample_url = str(inputs.get("sample_url") or "").strip()
                if not sample_path and not sample_url:
                    return ToolResult(
                        success=False,
                        error="Voice cloning requires 'reference_audio'/'sample_path' or 'sample_url'.",
                    )
                speed = str(inputs.get("speed") or inputs.get("speaking_rate") or "1")
                audio_bytes = self._client.post_form_audio(
                    "/clone",
                    data={
                        "text": text,
                        "sample_url": sample_url,
                        "language": lang,
                        "speed": speed,
                    },
                    file_fields={"sample": str(sample_path)} if sample_path else None,
                    timeout=self._client.default_timeout(600),
                )
                dest = self._client.write_audio_file(
                    audio_bytes, output_path, "speechma_clone_output.mp3"
                )
                return ToolResult(
                    success=True,
                    data={
                        "output_path": str(dest),
                        "provider": self.provider,
                        "operation": "clone",
                        "language": lang,
                        "speed": speed,
                        "duration_ms": round((time.time() - start) * 1000, 1),
                    },
                    artifacts=[str(dest)],
                    model="speechma-clone",
                    cost_usd=0.0,
                    duration_seconds=round(time.time() - start, 3),
                )

            if op == "design":
                description = str(
                    inputs.get("voice_description") or inputs.get("description") or ""
                ).strip()
                if not description:
                    return ToolResult(
                        success=False,
                        error="Voice design requires 'voice_description' or 'description'.",
                    )
                audio_bytes = self._client.post_form_audio(
                    "/design",
                    data={
                        "description": description,
                        "text": text,
                        "language": lang,
                    },
                    timeout=self._client.default_timeout(600),
                )
                dest = self._client.write_audio_file(
                    audio_bytes, output_path, "speechma_design_output.mp3"
                )
                return ToolResult(
                    success=True,
                    data={
                        "output_path": str(dest),
                        "provider": self.provider,
                        "operation": "design",
                        "description": description,
                        "language": lang,
                        "duration_ms": round((time.time() - start) * 1000, 1),
                    },
                    artifacts=[str(dest)],
                    model="speechma-design",
                    cost_usd=0.0,
                    duration_seconds=round(time.time() - start, 3),
                )

            # Standard /tts
            if len(text) > 2000:
                return ToolResult(
                    success=False,
                    error=(
                        f"Speechma /tts accepts at most 2000 characters (got {len(text)}). "
                        "Split narration into shorter segments."
                    ),
                )
            voice = _resolve_default_voice(
                inputs.get("voice") or inputs.get("voice_id"),
                inputs.get("language_code") or inputs.get("language"),
            )
            audio_bytes = self._client.post_json_audio(
                "/tts",
                {"text": text, "voice": voice},
                timeout=self._client.default_timeout(420),
            )
            dest = self._client.write_audio_file(
                audio_bytes, output_path, "speechma_tts_output.mp3"
            )
            return ToolResult(
                success=True,
                data={
                    "output_path": str(dest),
                    "provider": self.provider,
                    "operation": "tts",
                    "voice": voice,
                    "duration_ms": round((time.time() - start) * 1000, 1),
                },
                artifacts=[str(dest)],
                model=f"speechma-tts:{voice}",
                cost_usd=0.0,
                duration_seconds=round(time.time() - start, 3),
            )
        except SpeechmaError as exc:
            return ToolResult(success=False, error=str(exc))
        except Exception as exc:
            return ToolResult(success=False, error=f"speechma_tts failed: {exc}")
