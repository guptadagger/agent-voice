"""Score up to eight seconds of local 16 kHz float32 audio from stdin.

Dev setup under native/apple-speech/build (ignored by git):
  turn-env/ with numpy, onnxruntime and transformers >=4.48,<5
  smart-turn-v3.2-cpu.onnx from pipecat-ai/smart-turn-v3
  SHA256 2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f
Both can be symlinks to the existing Speech Pad benchmark installation.
"""
from pathlib import Path
import sys

import numpy as np
import onnxruntime as ort
from transformers import WhisperFeatureExtractor

audio = np.frombuffer(sys.stdin.buffer.read(128000 * 4), dtype="<f4")
features = WhisperFeatureExtractor(chunk_length=8)(
    np.pad(audio, (128000 - len(audio), 0)),
    sampling_rate=16000,
    return_tensors="np",
    padding="max_length",
    max_length=128000,
    truncation=True,
    do_normalize=True,
)
model = Path(__file__).parent / "build" / "smart-turn-v3.2-cpu.onnx"
session = ort.InferenceSession(str(model), providers=["CPUExecutionProvider"])
print(session.run(None, {"input_features": features.input_features.astype(np.float32)})[0].item())
