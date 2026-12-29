"""Unit and integration tests for Speechma Local API tools."""

from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import patch

import pytest

from lib.tts_config import DEFAULT_PRIORITY, PROVIDER_METADATA, load_tts_config, save_tts_config
from tools.analysis.speechma_stt import SpeechmaSTT
from tools.audio.speechma_music import SpeechmaMusic
from tools.audio.speechma_tts import SpeechmaTTS
from tools.audio.speechma_voice_changer import SpeechmaVoiceChanger
from tools.audio.tts_selector import TTSSelector
from tools.base_tool import ToolStatus
from tools.tool_registry import ToolRegistry

REAL_MP3_BYTES = b"\xff\xfb\x90\x64" + b"\x55" * 400
INVALID_HTML_BYTES = (
    b"<html><head><title>502 Bad Gateway</title></head>"
    b"<body><h1>502 Bad Gateway</h1><p>Upstream failure occurred.</p></body></html>"
)


class MockResp:
    def __init__(
        self,
        *,
        status_code: int = 200,
        content: bytes = b"",
        json_data: dict | None = None,
        text: str = "",
    ) -> None:
        self.status_code = status_code
        self._json_data = json_data
        if json_data is not None and not content:
            self.content = json.dumps(json_data).encode("utf-8")
        else:
            self.content = content
        self.text = text or self.content.decode("utf-8", "ignore")

    def json(self) -> dict:
        if self._json_data is not None:
            return self._json_data
        return json.loads(self.content.decode("utf-8"))


def _health_ok(*args, **kwargs):
    return MockResp(status_code=200, json_data={"ok": True, "output_dir": "/tmp/out"})


@pytest.fixture(autouse=True)
def _restore_tts_cfg():
    yield
    save_tts_config(
        {
            "primary_provider": "openaifm",
            "provider_priority": list(DEFAULT_PRIORITY),
            "allow_paid_providers": False,
            "auto_fallback": True,
            "manual_mode": False,
        }
    )


class TestSpeechmaDiscoveryAndStatus:
    def test_registry_discovers_all_speechma_tools(self):
        reg = ToolRegistry()
        reg.discover()
        for name in ("speechma_tts", "speechma_voice_changer", "speechma_music", "speechma_stt"):
            tool = reg.get(name)
            assert tool is not None, f"{name} missing from registry"
            assert tool.provider == "speechma"

        tts_names = {t.name for t in reg.get_by_capability("tts")}
        assert "speechma_tts" in tts_names
        assert "speechma_voice_changer" in {t.name for t in reg.get_by_capability("voice_conversion")}
        assert "speechma_music" in {t.name for t in reg.get_by_capability("music_generation")}
        assert "speechma_stt" in {t.name for t in reg.get_by_capability("transcription")}

    def test_status_reflects_health_and_disabled_flag(self, monkeypatch):
        tool = SpeechmaTTS()
        monkeypatch.setenv("SPEECHMA_API_URL", "http://127.0.0.1:8011")
        with patch("tools.audio._speechma_client.requests.get", side_effect=_health_ok) as m_get:
            assert tool.get_status() == ToolStatus.AVAILABLE
            assert m_get.call_args[0][0] == "http://127.0.0.1:8011/health"

        monkeypatch.setenv("SPEECHMA_DISABLED", "true")
        assert tool.get_status() == ToolStatus.UNAVAILABLE

    def test_setup_offer_present(self):
        info = SpeechmaTTS().get_info()
        assert info["setup_offer"]["env_var"] == "SPEECHMA_API_URL"
        assert info["setup_offer"]["default_url"] == "http://127.0.0.1:8000"


class TestSpeechmaTTS:
    def test_tts_success_and_voice_mapping(self, tmp_path):
        out = tmp_path / "out.mp3"
        tool = SpeechmaTTS()
        with (
            patch("tools.audio._speechma_client.requests.get", side_effect=_health_ok),
            patch(
                "tools.audio._speechma_client.requests.post",
                return_value=MockResp(content=REAL_MP3_BYTES),
            ) as m_post,
        ):
            res = tool.execute(
                {"text": "Namaste doston", "language_code": "hi-IN", "output_path": str(out)}
            )

        assert res.success is True
        assert out.read_bytes() == REAL_MP3_BYTES
        assert m_post.call_args[0][0].endswith("/tts")
        assert m_post.call_args[1]["json"] == {"text": "Namaste doston", "voice": "Swara"}

    def test_tts_rejects_over_2000_chars(self, tmp_path):
        tool = SpeechmaTTS()
        with patch("tools.audio._speechma_client.requests.get", side_effect=_health_ok):
            res = tool.execute({"text": "a" * 2001, "output_path": str(tmp_path / "x.mp3")})
        assert res.success is False
        assert "2000" in res.error

    def test_tts_rejects_html_payload(self, tmp_path):
        tool = SpeechmaTTS()
        with (
            patch("tools.audio._speechma_client.requests.get", side_effect=_health_ok),
            patch(
                "tools.audio._speechma_client.requests.post",
                return_value=MockResp(content=INVALID_HTML_BYTES),
            ),
        ):
            res = tool.execute({"text": "Hello", "output_path": str(tmp_path / "bad.mp3")})
        assert res.success is False
        assert "invalid audio" in res.error.lower()

    def test_clone_with_local_sample(self, tmp_path):
        sample = tmp_path / "sample.wav"
        sample.write_bytes(b"RIFF" + b"\x00" * 64)
        out = tmp_path / "cloned.mp3"
        tool = SpeechmaTTS()

        with (
            patch("tools.audio._speechma_client.requests.get", side_effect=_health_ok),
            patch(
                "tools.audio._speechma_client.requests.post",
                return_value=MockResp(content=REAL_MP3_BYTES),
            ) as m_post,
        ):
            res = tool.execute(
                {
                    "text": "Cloned voice speaking.",
                    "reference_audio": str(sample),
                    "language_code": "bn-IN",
                    "speed": 1.1,
                    "output_path": str(out),
                }
            )

        assert res.success is True
        assert res.data["operation"] == "clone"
        assert res.data["language"] == "bengali"
        assert m_post.call_args[0][0].endswith("/clone")
        assert m_post.call_args[1]["data"]["language"] == "bengali"
        assert "sample" in m_post.call_args[1]["files"]
        assert out.read_bytes() == REAL_MP3_BYTES

    def test_clone_with_sample_url_and_missing_sample_error(self, tmp_path):
        tool = SpeechmaTTS()
        with patch("tools.audio._speechma_client.requests.get", side_effect=_health_ok):
            bad = tool.execute({"operation": "clone", "text": "hi"})
            assert bad.success is False

        out = tmp_path / "cloned_url.mp3"
        with (
            patch("tools.audio._speechma_client.requests.get", side_effect=_health_ok),
            patch(
                "tools.audio._speechma_client.requests.post",
                return_value=MockResp(content=REAL_MP3_BYTES),
            ) as m_post,
        ):
            ok = tool.execute(
                {
                    "operation": "clone",
                    "text": "Hello",
                    "sample_url": "https://example.com/voice.mp3",
                    "output_path": str(out),
                }
            )
        assert ok.success is True
        assert m_post.call_args[1]["data"]["sample_url"] == "https://example.com/voice.mp3"

    def test_design_voice(self, tmp_path):
        out = tmp_path / "designed.mp3"
        tool = SpeechmaTTS()
        with (
            patch("tools.audio._speechma_client.requests.get", side_effect=_health_ok),
            patch(
                "tools.audio._speechma_client.requests.post",
                return_value=MockResp(content=REAL_MP3_BYTES),
            ) as m_post,
        ):
            res = tool.execute(
                {
                    "voice_description": "deep calm male news anchor voice",
                    "text": "Breaking news update.",
                    "language_code": "en-US",
                    "output_path": str(out),
                }
            )
        assert res.success is True
        assert res.data["operation"] == "design"
        assert m_post.call_args[0][0].endswith("/design")
        assert m_post.call_args[1]["data"]["description"] == "deep calm male news anchor voice"


class TestSpeechmaVoiceChanger:
    def test_voice_changer_uploads_source_and_target(self, tmp_path):
        src = tmp_path / "src.wav"
        tgt = tmp_path / "tgt.wav"
        src.write_bytes(b"src-audio")
        tgt.write_bytes(b"tgt-audio")
        out = tmp_path / "changed.mp3"

        tool = SpeechmaVoiceChanger()
        with (
            patch("tools.audio._speechma_client.requests.get", side_effect=_health_ok),
            patch(
                "tools.audio._speechma_client.requests.post",
                return_value=MockResp(content=REAL_MP3_BYTES),
            ) as m_post,
        ):
            res = tool.execute(
                {
                    "source_path": str(src),
                    "target_sample_path": str(tgt),
                    "language": "hi-IN",
                    "output_path": str(out),
                }
            )
        assert res.success is True
        assert out.read_bytes() == REAL_MP3_BYTES
        assert m_post.call_args[0][0].endswith("/changer")
        assert set(m_post.call_args[1]["files"].keys()) == {"source", "target_sample"}
        assert m_post.call_args[1]["data"]["language"] == "hindi"

    def test_voice_changer_requires_both_inputs(self):
        tool = SpeechmaVoiceChanger()
        res = tool.execute({"source_url": "https://example.com/a.mp3"})
        assert res.success is False


class TestSpeechmaMusicAndLyrics:
    def test_music_and_sfx_duration_clamping(self, tmp_path):
        tool = SpeechmaMusic()
        music_out = tmp_path / "bgm.mp3"
        sfx_out = tmp_path / "boom.mp3"

        with (
            patch("tools.audio._speechma_client.requests.get", side_effect=_health_ok),
            patch(
                "tools.audio._speechma_client.requests.post",
                return_value=MockResp(content=REAL_MP3_BYTES),
            ) as m_post,
        ):
            r1 = tool.execute(
                {
                    "operation": "music",
                    "prompt": "cinematic synthwave",
                    "duration_seconds": 10,  # clamped to 30
                    "output_path": str(music_out),
                }
            )
            assert r1.success is True
            assert m_post.call_args[0][0].endswith("/music")
            assert m_post.call_args[1]["data"]["duration"] == "30"

            r2 = tool.execute(
                {
                    "operation": "sfx",
                    "prompt": "thunderclap",
                    "duration_seconds": 25,  # clamped to 15
                    "output_path": str(sfx_out),
                }
            )
            assert r2.success is True
            assert m_post.call_args[0][0].endswith("/sfx")
            assert m_post.call_args[1]["data"]["duration"] == "15"

    def test_song_and_lyrics(self, tmp_path):
        tool = SpeechmaMusic()
        song_out = tmp_path / "song.mp3"
        lyrics_out = tmp_path / "lyrics.txt"

        with (
            patch("tools.audio._speechma_client.requests.get", side_effect=_health_ok),
            patch(
                "tools.audio._speechma_client.requests.post",
                return_value=MockResp(content=REAL_MP3_BYTES),
            ) as m_post,
        ):
            r_song = tool.execute(
                {
                    "operation": "song",
                    "caption": "happy pop with female vocal",
                    "prompt": "a celebratory song",
                    "duration_seconds": 45,
                    "language": "en-US",
                    "instrumental": True,
                    "output_path": str(song_out),
                }
            )
        assert r_song.success is True
        assert m_post.call_args[0][0].endswith("/song")
        assert m_post.call_args[1]["data"]["language"] == "en"
        assert m_post.call_args[1]["data"]["instrumental"] == "true"

        with (
            patch("tools.audio._speechma_client.requests.get", side_effect=_health_ok),
            patch(
                "tools.audio._speechma_client.requests.post",
                return_value=MockResp(json_data={"text": "[Verse]\nHappy day"}),
            ) as m_post,
        ):
            r_lyrics = tool.execute(
                {
                    "operation": "lyrics",
                    "prompt": "birthday song",
                    "language": "bn-IN",
                    "length": "short",
                    "output_path": str(lyrics_out),
                }
            )
        assert r_lyrics.success is True
        assert r_lyrics.data["text"] == "[Verse]\nHappy day"
        assert lyrics_out.read_text(encoding="utf-8") == "[Verse]\nHappy day"
        assert m_post.call_args[0][0].endswith("/lyrics")
        assert m_post.call_args[1]["data"]["language"] == "bn"


class TestSpeechmaSTT:
    def test_stt_writes_transcript_json(self, tmp_path):
        audio = tmp_path / "voice.wav"
        audio.write_bytes(b"RIFF" + b"\x00" * 64)
        tool = SpeechmaSTT()

        with (
            patch("tools.audio._speechma_client.requests.get", side_effect=_health_ok),
            patch(
                "tools.audio._speechma_client.requests.post",
                return_value=MockResp(json_data={"text": "Hello world from speechma."}),
            ) as m_post,
        ):
            res = tool.execute(
                {
                    "audio_path": str(audio),
                    "language": "en-US",
                    "timestamps": "sentence",
                    "output_dir": str(tmp_path),
                }
            )

        assert res.success is True
        assert res.data["transcript"] == "Hello world from speechma."
        assert res.data["language"] == "en"
        assert m_post.call_args[0][0].endswith("/stt")
        assert m_post.call_args[1]["data"]["timestamps"] == "sentence"
        out_json = tmp_path / "voice_transcript.json"
        assert out_json.is_file()
        assert json.loads(out_json.read_text(encoding="utf-8"))["transcript"] == "Hello world from speechma."


class TestSpeechmaSelectorIntegration:
    def test_speechma_in_default_tts_config(self):
        assert "speechma" in DEFAULT_PRIORITY
        assert "speechma" in PROVIDER_METADATA
        cfg = load_tts_config()
        assert cfg["enabled_providers"]["speechma"] is True

    def test_tts_selector_falls_back_to_speechma(self, tmp_path):
        out = tmp_path / "selector_speechma.mp3"
        selector = TTSSelector()

        with (
            patch("tools.audio.openaifm_tts.OpenAIFMTTS.get_status", return_value=ToolStatus.UNAVAILABLE),
            patch("tools.audio.kokoro_tts.KokoroTTS.get_status", return_value=ToolStatus.UNAVAILABLE),
            patch("tools.audio.voxcpm2.VoxCPM2TTS.get_status", return_value=ToolStatus.UNAVAILABLE),
            patch("tools.audio.piper_tts.PiperTTS.get_status", return_value=ToolStatus.UNAVAILABLE),
            patch("tools.audio._speechma_client.requests.get", side_effect=_health_ok),
            patch(
                "tools.audio._speechma_client.requests.post",
                return_value=MockResp(content=REAL_MP3_BYTES),
            ),
        ):
            res = selector.execute({"text": "Fallback to Speechma works.", "output_path": str(out)})

        assert res.success is True
        assert res.data["selected_provider"] == "speechma"
        assert res.data["selected_tool"] == "speechma_tts"
        assert out.read_bytes() == REAL_MP3_BYTES


def test_real_loopback_http_transport_roundtrip(tmp_path, monkeypatch):
    """Exercise SpeechmaClient -> SpeechmaTTS -> TTSSelector over a real local TCP socket."""
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    seen_paths: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def do_GET(self):
            seen_paths.append(self.path)
            if self.path == "/health":
                body = json.dumps({"ok": True, "output_dir": str(tmp_path)}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self):
            seen_paths.append(self.path)
            length = int(self.headers.get("Content-Length", "0"))
            _ = self.rfile.read(length)
            if self.path in ("/tts", "/clone", "/music"):
                self.send_response(200)
                self.send_header("Content-Type", "audio/mpeg")
                self.send_header("Content-Length", str(len(REAL_MP3_BYTES)))
                self.end_headers()
                self.wfile.write(REAL_MP3_BYTES)
                return
            if self.path == "/stt":
                body = json.dumps({"text": "Loopback STT ok"}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        monkeypatch.setenv("SPEECHMA_API_URL", f"http://127.0.0.1:{port}")
        tts_out = tmp_path / "loopback_tts.mp3"
        res_tts = SpeechmaTTS().execute({"text": "Loopback test", "output_path": str(tts_out)})
        assert res_tts.success is True
        assert tts_out.read_bytes() == REAL_MP3_BYTES

        audio_in = tmp_path / "in.wav"
        audio_in.write_bytes(b"RIFF" + b"\x00" * 64)
        res_stt = SpeechmaSTT().execute({"audio_path": str(audio_in)})
        assert res_stt.success is True
        assert res_stt.data["transcript"] == "Loopback STT ok"
        assert "/health" in seen_paths and "/tts" in seen_paths and "/stt" in seen_paths
    finally:
        server.shutdown()
        server.server_close()


def test_auto_start_launches_uvicorn_when_down(tmp_path, monkeypatch):
    from tools.audio._speechma_client import SpeechmaClient

    fake_dir = tmp_path / "speechma"
    fake_dir.mkdir()
    (fake_dir / "speechma_api.py").write_text("# stub", encoding="utf-8")

    monkeypatch.setenv("SPEECHMA_DIR", str(fake_dir))
    monkeypatch.setenv("SPEECHMA_API_URL", "http://127.0.0.1:8099")
    monkeypatch.setenv("SPEECHMA_ALLOW_AUTOSTART_IN_TESTS", "1")

    client = SpeechmaClient()
    health_calls = {"n": 0}

    def fake_available(timeout=1.5):
        health_calls["n"] += 1
        return health_calls["n"] >= 2

    with (
        patch.object(client, "is_available", side_effect=fake_available),
        patch("tools.audio._speechma_client.subprocess.Popen") as m_popen,
    ):
        assert client.ensure_available(startup_timeout=2.0) is True

    cmd = m_popen.call_args[0][0]
    assert "-m" in cmd and "uvicorn" in cmd and "speechma_api:app" in cmd
    assert "8099" in cmd


