"""Speechma Music, Sound Effects (SFX), Song, and Lyrics generation tool.

Routes to a locally running Speechma FastAPI server (`speechma_api:app`):
  - `operation="music"` -> `POST /music` (30-480s instrumental/music)
  - `operation="sfx"` -> `POST /sfx` (3-15s sound effect)
  - `operation="song"` -> `POST /song` (30-480s vocal or instrumental song)
  - `operation="lyrics"` -> `POST /lyrics` (JSON text lyrics generation)
"""

from __future__ import annotations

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


def _clamp_int(val: Any, default: int, low: int, high: int) -> int:
    if val is None:
        return default
    try:
        parsed = int(round(float(val)))
    except (TypeError, ValueError):
        return default
    return max(low, min(high, parsed))


class SpeechmaMusic(BaseTool):
    name = "speechma_music"
    version = "1.0.0"
    tier = ToolTier.GENERATE
    capability = "music_generation"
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
    fallback = "music_gen"
    fallback_tools = ["comfyui_music", "music_gen", "google_music", "suno_music"]
    agent_skills = ["music", "sound-effects"]

    capabilities = [
        "generate_background_music",
        "generate_sfx",
        "generate_song",
        "generate_lyrics",
    ]
    supports = {
        "custom_lyrics": True,
        "sfx": True,
        "song": True,
        "lyrics_generation": True,
        "offline": False,
    }
    best_for = [
        "free background music, sound effects, full songs, and lyrics via Speechma",
        "zero-key audio generation when a local Speechma server is running",
    ]
    not_good_for = [
        "offline generation without internet access",
    ]

    input_schema = {
        "type": "object",
        "properties": {
            "operation": {
                "type": "string",
                "enum": ["music", "sfx", "song", "lyrics"],
                "default": "music",
                "description": "Which Speechma audio endpoint to invoke.",
            },
            "prompt": {
                "type": "string",
                "description": "Music/SFX description or topic for song/lyrics generation.",
            },
            "caption": {
                "type": "string",
                "description": "Style caption for song generation (e.g. 'female vocal, pop, piano').",
            },
            "lyrics": {
                "type": "string",
                "description": "Explicit lyrics for 'song' (overrides prompt).",
            },
            "duration_seconds": {
                "type": "number",
                "description": "Target duration in seconds (music/song: 30-480, sfx: 3-15).",
            },
            "duration": {
                "type": "number",
                "description": "Alias for duration_seconds.",
            },
            "language": {
                "type": "string",
                "description": "Language code for song/lyrics (e.g. 'en', 'hi', 'bn').",
            },
            "length": {
                "type": "string",
                "enum": ["short", "long"],
                "default": "short",
                "description": "Lyrics length for operation='lyrics'.",
            },
            "instrumental": {
                "type": "boolean",
                "default": False,
                "description": "Whether song output should be instrumental only.",
            },
            "force_instrumental": {
                "type": "boolean",
                "description": "Alias for instrumental.",
            },
            "output_path": {
                "type": "string",
                "description": "Output MP3 path (or optional text path for operation='lyrics').",
            },
        },
    }

    resource_profile = ResourceProfile(
        cpu_cores=1, ram_mb=256, vram_mb=0, disk_mb=100, network_required=True
    )
    retry_policy = RetryPolicy(max_retries=1, backoff_seconds=1.0, retryable_errors=["timeout"])
    idempotency_key_fields = [
        "operation",
        "prompt",
        "caption",
        "lyrics",
        "duration_seconds",
        "language",
        "length",
        "instrumental",
    ]
    side_effects = ["writes audio or lyrics file to output_path", "calls local Speechma API server"]
    user_visible_verification = ["Listen to generated music/SFX/song for mood and quality"]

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
        op = str(inputs.get("operation") or "music").strip().lower()
        if op not in {"music", "sfx", "song", "lyrics"}:
            return ToolResult(
                success=False,
                error=f"Unsupported operation '{op}'. Expected music, sfx, song, or lyrics.",
            )

        if not self._client.ensure_available():
            return ToolResult(success=False, error=self._client.unavailable_reason())

        start = time.time()
        raw_dur = inputs.get("duration_seconds", inputs.get("duration"))
        output_path = inputs.get("output_path")

        try:
            if op == "lyrics":
                prompt = str(inputs.get("prompt") or "").strip()
                if not prompt:
                    return ToolResult(success=False, error="Parameter 'prompt' is required for lyrics.")
                lang = normalize_short_language(inputs.get("language"), default="en")
                length = str(inputs.get("length") or "short").strip().lower()
                if length not in {"short", "long"}:
                    length = "short"
                res = self._client.post_form_json(
                    "/lyrics",
                    data={"prompt": prompt, "language": lang, "length": length},
                    timeout=self._client.default_timeout(300),
                )
                lyrics_text = str(res.get("text") or "").strip()
                artifacts: list[str] = []
                if output_path:
                    dest = Path(output_path)
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    dest.write_text(lyrics_text, encoding="utf-8")
                    artifacts.append(str(dest))
                return ToolResult(
                    success=True,
                    data={
                        "text": lyrics_text,
                        "lyrics": lyrics_text,
                        "language": lang,
                        "length": length,
                        "provider": self.provider,
                        "operation": "lyrics",
                        **({"output_path": str(output_path)} if output_path else {}),
                    },
                    artifacts=artifacts,
                    model="speechma-lyrics",
                    cost_usd=0.0,
                    duration_seconds=round(time.time() - start, 3),
                )

            if op == "sfx":
                prompt = str(inputs.get("prompt") or "").strip()
                if not prompt:
                    return ToolResult(success=False, error="Parameter 'prompt' is required for sfx.")
                duration = _clamp_int(raw_dur, 10, 3, 15)
                audio_bytes = self._client.post_form_audio(
                    "/sfx",
                    data={"prompt": prompt, "duration": duration},
                    timeout=self._client.default_timeout(600),
                )
                dest = self._client.write_audio_file(
                    audio_bytes, output_path, "speechma_sfx.mp3"
                )
                return ToolResult(
                    success=True,
                    data={
                        "output_path": str(dest),
                        "provider": self.provider,
                        "operation": "sfx",
                        "duration_seconds": duration,
                    },
                    artifacts=[str(dest)],
                    model="speechma-sfx",
                    cost_usd=0.0,
                    duration_seconds=round(time.time() - start, 3),
                )

            if op == "song":
                caption = str(inputs.get("caption") or inputs.get("prompt") or "").strip()
                if not caption:
                    return ToolResult(
                        success=False,
                        error="Parameter 'caption' (or 'prompt') is required for song generation.",
                    )
                lyrics = str(inputs.get("lyrics") or "")
                prompt = str(inputs.get("prompt") or "") if not lyrics else ""
                duration = _clamp_int(raw_dur, 90, 30, 480)
                lang = (
                    normalize_short_language(inputs.get("language"), default="")
                    if inputs.get("language")
                    else ""
                )
                instrumental = bool(
                    inputs.get("instrumental", inputs.get("force_instrumental", False))
                )
                audio_bytes = self._client.post_form_audio(
                    "/song",
                    data={
                        "caption": caption,
                        "lyrics": lyrics,
                        "prompt": prompt,
                        "duration": duration,
                        "language": lang,
                        "instrumental": str(instrumental).lower(),
                    },
                    timeout=self._client.default_timeout(900),
                )
                dest = self._client.write_audio_file(
                    audio_bytes, output_path, "speechma_song.mp3"
                )
                return ToolResult(
                    success=True,
                    data={
                        "output_path": str(dest),
                        "provider": self.provider,
                        "operation": "song",
                        "caption": caption,
                        "duration_seconds": duration,
                        "instrumental": instrumental,
                    },
                    artifacts=[str(dest)],
                    model="speechma-song",
                    cost_usd=0.0,
                    duration_seconds=round(time.time() - start, 3),
                )

            # Default: op == "music"
            prompt = str(inputs.get("prompt") or "").strip()
            if not prompt:
                return ToolResult(success=False, error="Parameter 'prompt' is required for music.")
            duration = _clamp_int(raw_dur, 60, 30, 480)
            audio_bytes = self._client.post_form_audio(
                "/music",
                data={"prompt": prompt, "duration": duration},
                timeout=self._client.default_timeout(600),
            )
            dest = self._client.write_audio_file(
                audio_bytes, output_path, "speechma_music.mp3"
            )
            return ToolResult(
                success=True,
                data={
                    "output_path": str(dest),
                    "provider": self.provider,
                    "operation": "music",
                    "duration_seconds": duration,
                },
                artifacts=[str(dest)],
                model="speechma-music",
                cost_usd=0.0,
                duration_seconds=round(time.time() - start, 3),
            )
        except SpeechmaError as exc:
            return ToolResult(success=False, error=str(exc))
        except Exception as exc:
            return ToolResult(success=False, error=f"speechma_music failed: {exc}")
