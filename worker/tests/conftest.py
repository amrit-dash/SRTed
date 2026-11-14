import os
import sys
import types

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

# pipeline.py imports torch/torchaudio at module level. The retry tests never touch them,
# so stub them when they are not installed (the Docker image has them; a laptop may not).
try:
    import torch  # noqa: F401
    import torchaudio.pipelines  # noqa: F401
except ImportError:
    sys.modules.setdefault("torch", types.ModuleType("torch"))
    ta = types.ModuleType("torchaudio")
    tap = types.ModuleType("torchaudio.pipelines")
    tap.MMS_FA = None
    ta.pipelines = tap
    sys.modules["torchaudio"] = ta
    sys.modules["torchaudio.pipelines"] = tap
