#!/usr/bin/env python3
"""Compare a prebuilt upstream voxcpm-rs clone executable against MLX reports."""
import argparse
import hashlib
import json
import os
import re
import subprocess
import time
from pathlib import Path

def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

def main():
    p = argparse.ArgumentParser(description=__doc__)
    for name in ("binary", "model-dir", "reference", "transcript-file", "target-file", "out"):
        p.add_argument("--" + name, required=True, type=Path)
    p.add_argument("--repetitions", type=int, default=3)
    p.add_argument("--authorized", action="store_true")
    a = p.parse_args()
    if not a.authorized or not 1 <= a.repetitions <= 5:
        p.error("Authorized reference and 1-5 repetitions required")
    binary, model, ref = a.binary.resolve(), a.model_dir.resolve(), a.reference.resolve()
    transcript, target = a.transcript_file.read_text().strip(), a.target_file.read_text().strip()
    if not (binary.is_file() and model.is_dir() and ref.is_file() and transcript and target):
        p.error("Missing model, executable, or reference/target")
    out = a.out.resolve()
    out.mkdir(parents=True, exist_ok=False)
    rows = []
    env = dict(os.environ, MODE="combined", PROMPT_TEXT=transcript, VOXCPM_TIMESTEPS="7")
    for i in range(a.repetitions):
        wav = out / f"native-{i+1}.wav"
        start = time.perf_counter()
        proc = subprocess.run([str(binary), str(model), str(ref), target, str(wav)],
                              env=env, capture_output=True, text=True, timeout=1800)
        elapsed = time.perf_counter() - start
        (out / f"native-{i+1}.log").write_text(proc.stdout + "\n" + proc.stderr)
        if proc.returncode or not wav.is_file():
            raise RuntimeError(f"Native inference failed; see native-{i+1}.log")
        seconds = float(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries",
            "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", str(wav)], text=True))
        if seconds <= 0:
            raise RuntimeError("Invalid audio")
        rows.append({"file": wav.name, "cold_wall_seconds": round(elapsed,3),
                     "audio_seconds": round(seconds,3), "cold_rtf": round(elapsed/seconds,3)})
    result = {"engine": "voxcpm-rs", "conditioning": "combined", "timesteps": 7,
              "reference_audio_sha256": digest(ref),
              "reference_text_sha256": hashlib.sha256(transcript.encode()).hexdigest(),
              "target_text_sha256": hashlib.sha256(target.encode()).hexdigest(),
              "runs": rows, "manual_listening_required": True,
              "note": "Each native run includes process/model startup. Do not compare cold RTF to warm MLX inference."}
    (out / "native-comparison.json").write_text(json.dumps(result, indent=2))
    print(json.dumps(result, indent=2))

if __name__ == "__main__":
    main()
