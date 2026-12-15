"""Shared Whisper adapter for the CLI, speaker references, alignment and post-dub QA."""
import os
import sys
from functools import lru_cache
from pathlib import Path


def linux():
    return sys.platform.startswith('linux')


def model_id(model):
    if not linux():
        return model
    if os.getenv('STUDIO_WHISPER_MODEL'):
        return os.environ['STUDIO_WHISPER_MODEL']
    size = model.removeprefix('mlx-community/whisper-').removesuffix('-mlx')
    if size not in ('tiny', 'base', 'small', 'medium', 'large-v3'):
        raise ValueError(f'Ubuntu chưa hỗ trợ model Whisper {model}. Chọn small hoặc large-v3.')
    return 'Systran/faster-whisper-' + size


def device():
    requested = os.getenv('STUDIO_ASR_DEVICE', os.getenv('STUDIO_DEVICE', 'auto'))
    if requested not in ('auto', 'cuda', 'cpu'):
        raise ValueError('STUDIO_ASR_DEVICE phải là auto, cuda hoặc cpu.')
    if requested == 'cpu':
        return 'cpu'
    import ctranslate2
    try:
        if ctranslate2.get_cuda_device_count():
            # Load the venv's CUDA libraries before CTranslate2 starts decoding.
            import ctypes
            import sysconfig
            root = Path(sysconfig.get_path('purelib')) / 'nvidia'
            for package, soname in [('cublas', 'libcublas.so.12'), ('cudnn', 'libcudnn.so.9')]:
                path = root / package / 'lib' / soname
                ctypes.CDLL(str(path) if path.exists() else soname, mode=ctypes.RTLD_GLOBAL)
            return 'cuda'
    except (OSError, RuntimeError) as exc:
        if requested == 'cuda':
            raise
        print(f'Whisper CUDA không sẵn sàng, dùng CPU ({exc}).', file=sys.stderr)
    if requested == 'cuda':
        raise RuntimeError('Không tìm thấy CUDA cho Faster Whisper.')
    return 'cpu'


@lru_cache(maxsize=1)
def load(model, target):
    from faster_whisper import WhisperModel
    return WhisperModel(model, device=target, compute_type='int8_float32' if target == 'cuda' else 'int8',
                        cpu_threads=min(os.cpu_count() or 1, 6))


def transcribe(audio, *, path_or_hf_repo, verbose=False, **options):
    if not linux():
        import mlx_whisper
        return mlx_whisper.transcribe(audio, path_or_hf_repo=path_or_hf_repo, verbose=verbose, **options)
    model = path_or_hf_repo if Path(path_or_hf_repo).is_dir() else model_id(path_or_hf_repo)
    target = device()
    try:
        return decode(model, target, audio, options)
    except RuntimeError as error:
        requested = os.getenv('STUDIO_ASR_DEVICE', os.getenv('STUDIO_DEVICE', 'auto'))
        if target != 'cuda' or requested != 'auto' or not any(
                x in str(error).lower() for x in ('cuda', 'cublas', 'cudnn', 'out of memory')):
            raise
    print('Faster Whisper gặp lỗi CUDA, thử lại trên CPU.', file=sys.stderr)
    load.cache_clear()
    os.environ['STUDIO_ASR_DEVICE'] = 'cpu'
    return decode(model, 'cpu', audio, options)


def decode(model, target, audio, options):
    # CTranslate2 also raises during generator iteration, so materialize before returning.
    segments, info = load(model, target).transcribe(audio, beam_size=1, **options)
    items = [dict(start=s.start, end=s.end, text=s.text, words=[
        dict(start=w.start, end=w.end, word=w.word, probability=w.probability)
        for w in s.words or []]) for s in segments]
    return dict(text=''.join(s['text'] for s in items), language=info.language, segments=items)
