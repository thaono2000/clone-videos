"""Exercise GGUF continuation, warm cache and real MP4 decode using synthetic speech only."""
import json
from pathlib import Path
import subprocess
import tempfile

from create_dub_audio import create_audio


def check():
    with tempfile.TemporaryDirectory(prefix='studio-ubuntu-') as root:
        folder = Path(root)
        ref, voice, movie = folder / 'ref.wav', folder / 'voice.wav', folder / 'test.mp4'
        manifest = folder / 'manifest.json'
        reference = 'Hello and welcome to our video studio. This is a test of local speech recognition on this computer. Thank you for listening.'
        ffmpeg = ['ffmpeg', '-nostdin', '-v', 'error', '-y']
        subprocess.run(ffmpeg + ['-f', 'lavfi', '-i', f"flite=text='{reference}':voice=slt",
                                 '-ar', '16000', ref], check=True)
        manifest.write_text(json.dumps(dict(
            duration=12, cacheDir=str(folder / 'cache'),
            profiles={'a': dict(id='synthetic', referenceAudio=str(ref), referenceText=reference)},
            cues=[dict(start=0, end=5.8, speakerId='a', text='Xin chào các bạn.'),
                  dict(start=6, end=12, speakerId='a', text='Hôm nay trời rất đẹp.')])))
        for expected in (2, 0):
            create_audio(manifest, voice, 'voxcpm2-multi')
            metrics = json.loads((folder / 'voice.wav.metrics.json').read_text())
            if metrics['generation_calls'] != expected or metrics['cache_hits'] != 2 - expected:
                raise RuntimeError('VoxCPM2 cache verification failed')
            if expected:
                if metrics['model_metrics'][0]['reference_cache_hits'] != 1:
                    raise RuntimeError('AudioVAE features were not reused')
                print(json.dumps(metrics['model_metrics']))
        subprocess.run(ffmpeg + ['-f', 'lavfi', '-i', 'color=s=320x240:r=24:d=12',
                                 '-i', voice, '-c:v', 'libx264', '-preset', 'ultrafast',
                                 '-c:a', 'aac', movie], check=True)
        subprocess.run(ffmpeg + ['-xerror', '-i', movie, '-map', '0:v:0', '-map', '0:a:0',
                                 '-f', 'null', '-'], check=True)
        print('OK · VoxCPM2 GGUF · 2 cues · 2 cache hits · MP4 H.264/AAC')


if __name__ == '__main__':
    check()
