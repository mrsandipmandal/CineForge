"""Thin REST client for a locally running Speechma Local API server.

Connects CineForge to the Speechma FastAPI server (`speechma_api.py`,
default ``http://127.0.0.1:8000``) over HTTP/multipart requests without
embedding browser automation or CAPTCHA logic inside CineForge.
"""

from __future__ import annotations

import os
import subprocess
import sys
import time
from contextlib import ExitStack
from pathlib import Path
from typing import Any, Mapping, Optional
from urllib.parse import urlparse

import requests

from lib.audio_validator import validate_audio_bytes

DEFAULT_SPEECHMA_URL = "http://127.0.0.1:8000"

SPEECHMA_SETUP_OFFER: dict[str, Any] = {
    "kind": "local_server",
    "fix_complexity": "1-minute env-var if Speechma server is running; otherwise start uvicorn speechma_api:app",
    "env_var": "SPEECHMA_API_URL",
    "default_url": DEFAULT_SPEECHMA_URL,
    "health_check": "GET /health",
    "what_it_unlocks": [
        "free TTS via Speechma voices (Karan, Madhur, Swara, etc.)",
        "zero-shot voice cloning from local audio or URL",
        "text-described voice design and voice conversion",
        "music, sound effects (SFX), full songs, lyrics generation, and speech-to-text",
    ],
}

_VOICE_LANGUAGE_MAP: dict[str, str] = {
    "en": "english",
    "en-us": "english",
    "en-gb": "english",
    "en-in": "english",
    "en-au": "english",
    "hi": "hindi",
    "hi-in": "hindi",
    "bn": "bengali",
    "bn-in": "bengali",
    "bn-bd": "bengali",
    "es": "spanish",
    "es-es": "spanish",
    "fr": "french",
    "fr-fr": "french",
    "de": "german",
    "de-de": "german",
    "ja": "japanese",
    "ja-jp": "japanese",
    "zh": "chinese",
    "zh-cn": "chinese",
    "ar": "arabic",
    "pt": "portuguese",
    "pt-br": "portuguese",
    "ru": "russian",
    "ko": "korean",
    "ta": "tamil",
    "te": "telugu",
    "mr": "marathi",
}


class SpeechmaError(Exception):
    """Raised when the Speechma server returns an error or invalid response."""


def normalize_voice_language(language: Optional[str], default: str = "english") -> str:
    """Map BCP-47/short language codes (e.g. 'en-US', 'hi-IN') to Speechma form names."""
    if not language:
        return default
    cleaned = str(language).strip().lower()
    if not cleaned:
        return default
    if cleaned in _VOICE_LANGUAGE_MAP:
        return _VOICE_LANGUAGE_MAP[cleaned]
    base = cleaned.split("-")[0].split("_")[0]
    if base in _VOICE_LANGUAGE_MAP:
        return _VOICE_LANGUAGE_MAP[base]
    return cleaned


def normalize_short_language(language: Optional[str], default: str = "en") -> str:
    """Map BCP-47 tags like 'en-US' or 'bn-IN' to 2-letter codes ('en', 'bn')."""
    if not language:
        return default
    cleaned = str(language).strip().lower()
    if not cleaned:
        return default
    reverse = {v: k for k, v in _VOICE_LANGUAGE_MAP.items() if "-" not in k}
    if cleaned in reverse:
        return reverse[cleaned]
    return cleaned.split("-")[0].split("_")[0] or default


class SpeechmaClient:
    """HTTP client for a running Speechma Local API server."""

    def __init__(self, server_url: Optional[str] = None) -> None:
        self._explicit_url = server_url.rstrip("/") if server_url else None

    @property
    def server_url(self) -> str:
        resolved = self._explicit_url or os.environ.get("SPEECHMA_API_URL") or DEFAULT_SPEECHMA_URL
        return resolved.rstrip("/")

    def _proxy_kwargs(self) -> dict[str, Any]:
        host = (urlparse(self.server_url).hostname or "").lower()
        if host in {"127.0.0.1", "localhost", "::1"}:
            return {"proxies": {"http": None, "https": None}}
        return {}

    @staticmethod
    def is_disabled() -> bool:
        return os.environ.get("SPEECHMA_DISABLED", "").strip().lower() in {"1", "true", "yes"}

    @property
    def is_default_url(self) -> bool:
        return not os.environ.get("SPEECHMA_API_URL")

    def default_timeout(self, fallback: int = 600) -> int:
        raw = os.environ.get("SPEECHMA_TIMEOUT", "").strip()
        if raw.isdigit() and int(raw) > 0:
            return int(raw)
        return fallback

    def unavailable_reason(self) -> str:
        if self.is_disabled():
            return "Speechma is disabled via SPEECHMA_DISABLED=true."
        if self.is_default_url:
            return (
                f"No Speechma server reachable at {self.server_url} (default). "
                "Start the Speechma FastAPI server (`uvicorn speechma_api:app --host 127.0.0.1 --port 8000`) "
                "or set SPEECHMA_API_URL in .env."
            )
        return (
            f"Speechma server not reachable at {self.server_url}. "
            "Check that `speechma_api:app` is running and SPEECHMA_API_URL is correct."
        )

    @staticmethod
    def is_auto_start_enabled() -> bool:
        raw = os.environ.get("SPEECHMA_AUTO_START", "true").strip().lower()
        return raw not in {"0", "false", "no", "off"}

    @staticmethod
    def resolve_speechma_dir() -> Optional[Path]:
        explicit = os.environ.get("SPEECHMA_DIR", "").strip()
        if explicit:
            p = Path(explicit).expanduser()
            return p if (p / "speechma_api.py").is_file() else None
        sibling = Path(__file__).resolve().parents[3] / "speechma"
        if (sibling / "speechma_api.py").is_file():
            return sibling
        return None

    def _is_loopback_url(self) -> bool:
        host = (urlparse(self.server_url).hostname or "").lower()
        return host in {"127.0.0.1", "localhost", "::1"}

    def ensure_available(self, startup_timeout: float = 15.0) -> bool:
        """Return True if Speechma is healthy, auto-starting local uvicorn if needed."""
        if self.is_disabled():
            return False
        if self.is_available():
            return True
        if os.environ.get("PYTEST_CURRENT_TEST") and not os.environ.get("SPEECHMA_ALLOW_AUTOSTART_IN_TESTS"):
            return False
        if not self.is_auto_start_enabled() or not self._is_loopback_url():
            return False

        speechma_dir = self.resolve_speechma_dir()
        if speechma_dir is None:
            return False

        parsed = urlparse(self.server_url)
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or 8000

        venv_py = speechma_dir / "venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        py_exe = str(venv_py) if venv_py.is_file() else sys.executable

        try:
            subprocess.Popen(
                [
                    py_exe,
                    "-m",
                    "uvicorn",
                    "speechma_api:app",
                    "--host",
                    host,
                    "--port",
                    str(port),
                ],
                cwd=str(speechma_dir),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=(os.name != "nt"),
            )
        except Exception:
            return False

        deadline = time.monotonic() + startup_timeout
        while time.monotonic() < deadline:
            if self.is_available(timeout=1.0):
                return True
            time.sleep(0.4)
        return False

    def is_available(self, timeout: float = 1.5) -> bool:
        if self.is_disabled():
            return False
        try:
            resp = requests.get(f"{self.server_url}/health", timeout=timeout, **self._proxy_kwargs())
            if resp.status_code != 200:
                return False
            data = resp.json()
            return bool(isinstance(data, dict) and data.get("ok"))
        except Exception:
            return False

    @staticmethod
    def _extract_error(resp: requests.Response) -> str:
        try:
            payload = resp.json()
            if isinstance(payload, dict):
                detail = payload.get("detail") or payload.get("error") or payload.get("message")
                if detail:
                    return str(detail)
        except Exception:
            pass
        text = (resp.text or "").strip()
        return text[:300] if text else f"HTTP {resp.status_code}"

    def post_json_audio(
        self,
        endpoint: str,
        payload: Mapping[str, Any],
        *,
        timeout: Optional[int] = None,
    ) -> bytes:
        url = f"{self.server_url}/{endpoint.lstrip('/')}"
        try:
            resp = requests.post(
                url,
                json=dict(payload),
                timeout=timeout or self.default_timeout(420),
                **self._proxy_kwargs(),
            )
        except requests.RequestException as exc:
            raise SpeechmaError(f"Request to {url} failed: {exc}") from exc

        if resp.status_code != 200:
            raise SpeechmaError(
                f"Speechma {endpoint} failed ({resp.status_code}): {self._extract_error(resp)}"
            )
        return self._validate_audio_content(resp.content, endpoint)

    def post_form_audio(
        self,
        endpoint: str,
        *,
        data: Optional[Mapping[str, Any]] = None,
        file_fields: Optional[Mapping[str, str]] = None,
        timeout: Optional[int] = None,
    ) -> bytes:
        resp = self._post_form(
            endpoint,
            data=data,
            file_fields=file_fields,
            timeout=timeout or self.default_timeout(600),
        )
        return self._validate_audio_content(resp.content, endpoint)

    def post_form_json(
        self,
        endpoint: str,
        *,
        data: Optional[Mapping[str, Any]] = None,
        file_fields: Optional[Mapping[str, str]] = None,
        timeout: Optional[int] = None,
    ) -> dict[str, Any]:
        resp = self._post_form(
            endpoint,
            data=data,
            file_fields=file_fields,
            timeout=timeout or self.default_timeout(600),
        )
        try:
            parsed = resp.json()
        except Exception as exc:
            raise SpeechmaError(
                f"Speechma {endpoint} returned invalid JSON: {exc}"
            ) from exc
        if not isinstance(parsed, dict):
            raise SpeechmaError(f"Speechma {endpoint} returned unexpected JSON payload.")
        return parsed

    def _post_form(
        self,
        endpoint: str,
        *,
        data: Optional[Mapping[str, Any]] = None,
        file_fields: Optional[Mapping[str, str]] = None,
        timeout: int = 600,
    ) -> requests.Response:
        url = f"{self.server_url}/{endpoint.lstrip('/')}"
        form_data = {k: str(v) for k, v in (data or {}).items() if v is not None}

        with ExitStack() as stack:
            files: dict[str, tuple[str, Any]] = {}
            for field_name, file_path_str in (file_fields or {}).items():
                if not file_path_str:
                    continue
                p = Path(file_path_str)
                if not p.is_file():
                    raise SpeechmaError(f"Input file for '{field_name}' does not exist: {p}")
                fh = stack.enter_context(open(p, "rb"))
                files[field_name] = (p.name, fh)

            try:
                resp = requests.post(
                    url,
                    data=form_data,
                    files=files or None,
                    timeout=timeout,
                    **self._proxy_kwargs(),
                )
            except requests.RequestException as exc:
                raise SpeechmaError(f"Request to {url} failed: {exc}") from exc

        if resp.status_code != 200:
            raise SpeechmaError(
                f"Speechma {endpoint} failed ({resp.status_code}): {self._extract_error(resp)}"
            )
        return resp

    @staticmethod
    def _validate_audio_content(content: bytes, endpoint: str) -> bytes:
        ok, _, reason = validate_audio_bytes(content, min_bytes=100)
        if not ok:
            raise SpeechmaError(f"Speechma {endpoint} returned invalid audio: {reason}")
        return content

    @staticmethod
    def write_audio_file(
        content: bytes,
        output_path: Optional[str | Path],
        default_name: str,
    ) -> Path:
        ok, _, reason = validate_audio_bytes(content, min_bytes=100)
        if not ok:
            raise SpeechmaError(f"Invalid audio payload: {reason}")
        dest = Path(output_path or default_name)
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_name(dest.name + ".part")
        tmp.write_bytes(content)
        tmp.replace(dest)
        return dest
