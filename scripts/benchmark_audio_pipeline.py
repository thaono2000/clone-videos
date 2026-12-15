#!/usr/bin/env python3
"""Offline CPU benchmark. Synthesized test tones only, in a private temporary directory."""
import argparse
import contextlib
import io
import json
import math
import os
import tempfile
import time
import wave
from pathlib import Path

from create_dub_audio import RATE, cache_key, model_config, create_audio, file_hash


def tone(path, seconds, frequency):
    import array
    import sys
    # Repeat a 10 ms cycle rather than generating an entire episode in Python.
    cycle = array.array("h", (round(18000 * math.sin(2 * math.pi * frequency * i / RATE))
                              for i in range(RATE // 100)))
    if sys.byteorder != "little":
        cycle.byteswap()
    with wave.open(str(path), "wb") as audio:
        audio.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        audio.writeframes(cycle.tobytes() * round(seconds * 100))


def fixture(root, count, duration):
    ref = root / "tone.wav"
    tone(ref, 1, 400)
    digest = file_hash(ref)
    profiles = {}
    cues = []
    step = duration / count
    for i in range(count):
        speaker = f"fixture-{i % 3}"
        profiles[speaker] = {"id": speaker, "referenceAudio": str(ref), "referenceText": "tone"}
        text = f"tone {i}"
        start = i * step
        window = step * 0.75
        cues.append(dict(speakerId=speaker, text=text, start=start, end=start + window))
        key = cache_key(speaker, text, digest, "tone", model=model_config({})['model'], inference_timesteps=5)
        tone(root / f"{speaker}-{key}.wav", window * (1.18 if i % 5 == 0 else 0.85),
             300 + 100 * (i % 3))
    manifest = root / "fixture.json"
    manifest.write_text(json.dumps(dict(profiles=profiles, cacheDir=str(root), cues=cues,
                                        duration=duration, ttsMode="fast")), encoding="utf8")
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--episodes", type=int, default=3)
    parser.add_argument("--cues", type=int, default=111)
    parser.add_argument("--duration", type=float, default=435.329)
    args = parser.parse_args()
    if not (1 <= args.episodes <= 30 and 1 <= args.cues <= 2000
            and 0.8 <= args.duration / args.cues <= 30 and args.duration <= 3600):
        parser.error("Use 1-30 episodes of up to 3600 seconds and 1-2000 cues, 0.8-30 s apart.")
    # Fixtures always use the eager cache namespace. Never trigger a real model download.
    os.environ.pop("STUDIO_VOXCPM_COMPILE", None)
    rows = []
    with tempfile.TemporaryDirectory(prefix="studio-cpu-bench-") as folder:
        root = Path(folder)
        manifest = fixture(root, args.cues, args.duration)
        output = root / "track.wav"
        for _ in range(args.episodes):
            start = time.perf_counter()
            with contextlib.redirect_stdout(io.StringIO()):
                create_audio(manifest, output, "voxcpm2-multi")
            elapsed = time.perf_counter() - start
            metrics = json.loads(Path(str(output) + ".metrics.json").read_text(encoding="utf8"))
            if metrics["generation_calls"] or metrics["cache_hits"] != args.cues:
                raise RuntimeError("Expected all clips to be supplied by the fixture")
            rows.append(dict(seconds=round(elapsed, 4), mixer=metrics["mixer_backend"],
                             stages=metrics["stage_seconds"], wav_sha256=file_hash(output)))
            output.unlink()
    if len({row["wav_sha256"] for row in rows}) != 1:
        raise RuntimeError("Inconsistent WAV output across repetitions")
    print(json.dumps(dict(scope="cached tone fitting and stereo mix only", cues=args.cues,
                          duration=args.duration, runs=rows,
                          total_seconds=round(sum(r["seconds"] for r in rows), 4)), indent=2))


if __name__ == "__main__":
    main()
