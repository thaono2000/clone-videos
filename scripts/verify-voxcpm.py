#!/usr/bin/env python3
"""Run a synthetic speech check on the native VoxCPM2 backend."""
import array
import json
import resource
import sys
import tempfile
import time
import wave
from pathlib import Path

if sys.platform.startswith("linux"):
    from runpy import run_path
    run_path(str(Path(__file__).with_name("verify-linux.py")), run_name="__main__")
    sys.exit(0)

import mlx.core as mx
from mlx_audio.audio_io import write as audio_write
from mlx_audio.tts.utils import load_model


def main():
    started = time.perf_counter()
    if mx.default_device().type != mx.DeviceType.gpu:
        raise RuntimeError('MLX did not select the Apple GPU device.')
    model = load_model('mlx-community/VoxCPM2-4bit')
    with tempfile.TemporaryDirectory(prefix='studio-voxcpm-test-') as folder:
        output = Path(folder) / 'synthetic-vi.wav'
        text = 'Xin chào, đây là bài kiểm tra tổng hợp tiếng Việt chạy hoàn toàn trên máy của bạn.'
        result = next(model.generate(text=text, inference_timesteps=7, cfg_value=2.0, max_tokens=512))
        audio_write(str(output), result.audio, result.sample_rate)
        with wave.open(str(output), 'rb') as audio:
            frames = audio.getnframes()
            sample_rate = audio.getframerate()
            samples = array.array('h')
            samples.frombytes(audio.readframes(frames))
            if sys.byteorder != 'little':
                samples.byteswap()
            peak = max((abs(value) for value in samples), default=0) / 32768
            rms = (sum((value / 32768) ** 2 for value in samples) / max(len(samples), 1)) ** 0.5
            duration = frames / sample_rate
        if duration < 0.5 or peak < 0.005 or rms < 0.001:
            raise RuntimeError(f'VoxCPM2 output failed audio validation (duration={duration:.2f}s, peak={peak:.5f}).')
    usage = resource.getrusage(resource.RUSAGE_SELF)
    rss_scale = 1024 * 1024 if sys.platform == 'darwin' else 1024
    print(json.dumps({
        'status': 'passed',
        'model': 'mlx-community/VoxCPM2-4bit',
        'mode': 'zero-shot TTS; no reference audio and no voice cloning',
        'device': 'Apple GPU / MLX',
        'sampleRate': sample_rate,
        'audioSeconds': round(duration, 2),
        'peak': round(peak, 4),
        'rms': round(rms, 4),
        'wallSeconds': round(time.perf_counter() - started, 2),
        'cpuSeconds': round(usage.ru_utime + usage.ru_stime, 2),
        'peakRssMiB': round(usage.ru_maxrss / rss_scale, 1),
    }, ensure_ascii=False))


if __name__ == '__main__':
    main()
