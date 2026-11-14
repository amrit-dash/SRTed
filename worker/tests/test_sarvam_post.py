import io

import pytest

import pipeline


class Resp:
    def __init__(self, status, text="", payload=None):
        self.status_code = status
        self.text = text
        self._payload = payload or {}

    def json(self):
        return self._payload


@pytest.fixture
def no_sleep(monkeypatch):
    sleeps = []
    monkeypatch.setattr(pipeline.time, "sleep", sleeps.append)
    return sleeps


def fake_post(monkeypatch, responses):
    """Each call records the upload's position, reads it, then returns the next response."""
    calls = []

    def post(url, headers=None, timeout=None, **kw):
        f = kw["files"]["file"][1]
        pos = f.tell()
        calls.append({"pos": pos, "body": f.read()})
        return responses.pop(0)

    monkeypatch.setattr(pipeline.requests, "post", post)
    return calls


def upload():
    return {"file": ("seg.wav", io.BytesIO(b"RIFFdata"), "audio/wav")}


def test_500_then_200_rewinds_upload(monkeypatch, no_sleep):
    calls = fake_post(monkeypatch, [Resp(500, "boom"), Resp(200, payload={"transcript": "ok"})])
    out = pipeline.Sarvam("k3y")._post("/speech-to-text", files=upload())
    assert out == {"transcript": "ok"}
    assert [c["pos"] for c in calls] == [0, 0]
    assert [c["body"] for c in calls] == [b"RIFFdata", b"RIFFdata"]
    assert no_sleep == [2]


def test_flaky_400_is_retried(monkeypatch, no_sleep):
    bad = Resp(400, '{"error":"Failed to read the file, please check the audio format."}')
    calls = fake_post(monkeypatch, [bad, bad, Resp(200, payload={"transcript": "ok"})])
    out = pipeline.Sarvam("k3y")._post("/speech-to-text", files=upload())
    assert out == {"transcript": "ok"}
    assert len(calls) == 3
    assert all(c["pos"] == 0 for c in calls)
    assert no_sleep == [2, 4]


def test_flaky_400_budget_is_bounded(monkeypatch, no_sleep):
    bad = Resp(400, "Failed to read the file")
    calls = fake_post(monkeypatch, [bad] * 5)
    with pytest.raises(RuntimeError, match="Failed to read the file"):
        pipeline.Sarvam("k3y")._post("/speech-to-text", files=upload())
    assert len(calls) == 5  # first try + 4 extra retries, then final
    assert no_sleep == [2, 4, 8, 16]


def test_other_400_is_final(monkeypatch, no_sleep):
    calls = fake_post(monkeypatch, [Resp(400, "Invalid model"), Resp(200)])
    with pytest.raises(RuntimeError, match="400 Invalid model"):
        pipeline.Sarvam("k3y")._post("/speech-to-text", files=upload())
    assert len(calls) == 1
    assert no_sleep == []


def test_error_never_contains_key(monkeypatch, no_sleep):
    fake_post(monkeypatch, [Resp(403, "bad key secret-k3y")])
    with pytest.raises(RuntimeError) as e:
        pipeline.Sarvam("secret-k3y")._post("/speech-to-text", files=upload())
    assert "secret-k3y" not in str(e.value)
