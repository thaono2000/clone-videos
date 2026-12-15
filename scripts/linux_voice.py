"""One GGUF process per ModelStore. Reference PCM stays in the private pipe."""
import json
import os
from pathlib import Path
import subprocess
import sys
import wave

HOME = Path(__file__).resolve().parents[1] / '.studio-linux'
BINARY = HOME / 'build/studio-voxcpm'
BASE = HOME / 'VoxCPM2-BaseLM-Q8_0.gguf'
ACOUSTIC = HOME / 'VoxCPM2-Acoustic-F16.gguf'


def backend():
    if not BINARY.is_file() or not BASE.is_file() or not ACOUSTIC.is_file():
        raise RuntimeError('Thiếu VoxCPM2 GGUF. Chạy npm run setup:voxcpm.')
    requested = os.getenv('STUDIO_TTS_DEVICE', os.getenv('STUDIO_DEVICE', 'auto'))
    if requested not in ('auto', 'cuda', 'cpu'):
        raise ValueError('STUDIO_TTS_DEVICE phải là auto, cuda hoặc cpu.')
    detected = subprocess.check_output([BINARY, '--check'], text=True, timeout=30).strip()
    if detected not in ('cuda', 'cpu') or (requested == 'cuda' and detected != 'cuda'):
        raise RuntimeError('VoxCPM2 chưa có CUDA. Kiểm tra nvcc, driver và chạy lại npm run setup:voxcpm.')
    return detected if requested == 'auto' else requested


class GGUFVoice:
    def __init__(self, name):
        self.device = backend()
        self.auto = os.getenv('STUDIO_TTS_DEVICE', os.getenv('STUDIO_DEVICE', 'auto')) == 'auto'
        self.hits = 0
        self.process = None
        self.start()

    def start(self):
        layers = int(os.getenv('STUDIO_GPU_LAYERS', '16')) if self.device == 'cuda' else 0
        if self.device == 'cuda' and layers < 1:
            raise ValueError('STUDIO_GPU_LAYERS phải dương khi bật CUDA.')
        threads = max(1, min(os.cpu_count() or 1, 6))
        self.process = subprocess.Popen([BINARY, BASE, ACOUSTIC, str(layers), str(threads)],
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        if self.process.stdout.readline() != b'ready 48000\n':
            self.fallback('Không nạp được VoxCPM2 GGUF.')

    def fallback(self, message):
        self.close()
        if not self.auto or self.device == 'cpu':
            raise RuntimeError(message)
        print('VoxCPM2 CUDA lỗi, chuyển sang CPU.', file=sys.stderr)
        self.device = 'cpu'
        self.start()

    def generate(self, task, pcm, path):
        header = dict(text=task['text'], transcript=task['reference_text'], frames=len(pcm) // 2,
                      steps=task['config']['inference_timesteps'], cfg=task['config']['cfg_value'])
        try:
            self.process.stdin.write(json.dumps(header).encode() + b'\n' + pcm)
            self.process.stdin.flush()
            count, hit = map(int, self.process.stdout.readline().split())
            if not 0 < count <= 48000 * 120:
                raise ValueError('Invalid frame count')
            audio = self.process.stdout.read(count * 2)
            if len(audio) != count * 2:
                raise EOFError()
        except (OSError, ValueError, EOFError):
            self.fallback("VoxCPM2 GGUF lỗi khi tạo câu " + str(task['index']))
            return self.generate(task, pcm, path)
        self.hits += hit
        with wave.open(str(path), 'wb') as out:
            out.setparams((1, 2, 48000, 0, 'NONE', ''))
            out.writeframes(audio)
        return count / 48000

    def close(self):
        if self.process:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
            self.process.stdout.close()
            try:
                self.process.stdin.close()
            except BrokenPipeError:
                pass
            self.process = None


def read_reference(path):
    pcm = subprocess.check_output(['ffmpeg', '-nostdin', '-v', 'error', '-i', str(path), '-t', '61',
                                   '-ac', '1', '-ar', '16000', '-f', 's16le', '-'])
    if not 0 < len(pcm) <= 60 * 32000:
        raise ValueError('Mẫu giọng trống hoặc dài quá 60 giây.')
    return pcm
