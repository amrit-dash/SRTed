import json
import os
import shutil
import subprocess

import pytest

import user_keys

MASTER = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="  # bytes 0..31, test only
# Keys are sealed by the built functions code, which proves Node output opens in Python.
KEYS_JS = os.path.join(os.path.dirname(__file__), "..", "..", "functions", "lib", "keys.js")


class Db:
    def __init__(self, docs): self.docs = docs
    def collection(self, name): self.name = name; return self
    def document(self, uid): self.uid = uid; return self
    def get(self): return self
    @property
    def exists(self): return (self.name, self.uid) in self.docs
    def to_dict(self): return self.docs[(self.name, self.uid)]


@pytest.fixture(autouse=True)
def env(monkeypatch):
    monkeypatch.setenv("SARVAM_API_KEY", "admin-key")
    monkeypatch.setenv("USER_KEY_ENCRYPTION", MASTER)


@pytest.fixture
def sealed():
    if not shutil.which("node") or not os.path.exists(KEYS_JS):
        pytest.skip("build functions/ first")
    js = f"console.log(JSON.stringify(require({json.dumps(os.path.abspath(KEYS_JS))}).sealKey({json.dumps(MASTER)}, 'uid-1', 'own-key')))"
    return json.loads(subprocess.check_output(["node", "-e", js]))


def test_own_key_sealed_by_functions_opens_here(sealed):
    assert user_keys.key_for(Db({("userKeys", "uid-1"): sealed}), {"uid": "uid-1", "keySource": "own"}) == "own-key"


def test_someone_elses_sealed_key_does_not_open(sealed):
    with pytest.raises(Exception):
        user_keys.key_for(Db({("userKeys", "uid-2"): sealed}), {"uid": "uid-2", "keySource": "own"})


@pytest.mark.parametrize("job", [{"uid": "uid-1", "keySource": "admin"}, {"uid": "uid-1"}])
def test_admin_key_jobs_and_older_jobs(job):
    assert user_keys.key_for(Db({}), job) == "admin-key"


def test_removed_own_key_never_falls_back_to_admin_key():
    with pytest.raises(RuntimeError, match="was removed"):
        user_keys.key_for(Db({}), {"uid": "uid-1", "keySource": "own"})
