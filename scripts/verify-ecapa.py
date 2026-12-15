#!/usr/bin/env python3
"""Smoke-test the production ECAPA embedding helper on local synthetic speech."""
import json
import resource
import sys
import time
import tempfile
from pathlib import Path

from speaker_pipeline import embeddings, speaker_device


def main():
    if len(sys.argv) != 2:
        raise SystemExit('Usage: verify-ecapa.py synthetic-reference.wav')
    audio = Path(sys.argv[1]).resolve(strict=True)
    speaker = {'speaker_id': 'SYNTHETIC_TEST', 'reference': {'path': str(audio)}}
    started = time.perf_counter()
    with tempfile.TemporaryDirectory(prefix='studio-ecapa-test-') as folder:
        embeddings([speaker], Path(folder))
    vector = speaker.get('embedding') or []
    if not speaker.get('embedding_verified') or len(vector) != 192:
        raise RuntimeError(f'ECAPA returned an invalid embedding ({len(vector)} dimensions).')
    usage = resource.getrusage(resource.RUSAGE_SELF)
    rss_scale = 1024 * 1024 if sys.platform == 'darwin' else 1024
    print(json.dumps({
        'status': 'passed',
        'engine': 'speechbrain-ecapa-voxceleb',
        'device': speaker_device(),
        'embeddingDimensions': len(vector),
        'seconds': round(time.perf_counter() - started, 2),
        'cpuSeconds': round(usage.ru_utime + usage.ru_stime, 2),
        'peakRssMiB': round(usage.ru_maxrss / rss_scale, 1),
        'fixture': 'Local synthetic speech synthesis; no external speaker',
    }))


if __name__ == '__main__':
    main()
