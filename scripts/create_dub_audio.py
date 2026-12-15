#!/usr/bin/env python3
"""Create a locally synthesized, subtitle-timed Vietnamese voice track."""
import array
import gc
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
import json
import math
import os
import platform
import resource
import shutil
import subprocess
import struct
import sys
import tempfile
import time
import wave
import hashlib
from pathlib import Path

RATE = 48000
CHUNK = RATE


def run(args):
    try:
        result = subprocess.run(args, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    except OSError as error:
        raise RuntimeError(f"Không chạy được {Path(args[0]).name}.") from error
    if result.returncode:
        raise RuntimeError(f"{Path(args[0]).name} không tạo được âm thanh tiếng Việt.")


def read_clip(path):
    with wave.open(str(path), "rb") as audio:
        if audio.getnchannels() != 1 or audio.getsampwidth() != 2 or audio.getframerate() != RATE:
            raise RuntimeError("Định dạng âm thanh giọng đọc không hợp lệ.")
        samples = array.array("h")
        samples.frombytes(audio.readframes(audio.getnframes()))
        if len(samples) != audio.getnframes():
            raise RuntimeError("WAV bị thiếu dữ liệu âm thanh.")
        if sys.byteorder != "little":
            samples.byteswap()
        return samples


def write_track(path, clips, duration, *, numpy=None):
    frames = max(1, math.ceil(duration * RATE))
    by_chunk = {}
    for start, samples in clips:
        first = max(0, round(start * RATE))
        last = min(frames, first + len(samples))
        if last <= first:
            continue
        for index in range(first // CHUNK, (last - 1) // CHUNK + 1):
            by_chunk.setdefault(index, []).append((first, last, samples))

    with wave.open(str(path), "wb") as output:
        output.setnchannels(2)
        output.setsampwidth(2)
        output.setframerate(RATE)
        for offset in range(0, frames, CHUNK):
            count = min(CHUNK, frames - offset)
            entries = by_chunk.get(offset // CHUNK)
            if not entries:
                output.writeframesraw(b"\0" * count * 4)
                continue
            gain = 0.82 / len(entries)
            if numpy is not None:
                # Match Python's wide accumulator, double precision and ties-to-even.
                mixed = numpy.zeros(count, dtype=numpy.int64)
                for first, last, samples in entries:
                    left = max(first, offset)
                    right = min(last, offset + count)
                    mixed[left-offset:right-offset] += numpy.frombuffer(
                        samples, dtype=numpy.int16, count=right-left, offset=2*(left-first))
                mono = numpy.rint(mixed * gain).clip(-32768, 32767).astype("<i2")
                output.writeframesraw(mono.repeat(2).tobytes())
                continue
            mixed = [0] * count
            for first, last, samples in entries:
                left = max(offset, first)
                right = min(offset + count, last)
                source_start = left - first
                target_start = left - offset
                for i in range(right - left):
                    mixed[target_start + i] += samples[source_start + i]
            stereo = array.array("h")
            for sample in mixed:
                value = max(-32768, min(32767, round(sample * gain)))
                stereo.extend((value, value))
            if sys.byteorder != "little":
                stereo.byteswap()
            output.writeframesraw(stereo.tobytes())


def write_track_selected(path, clips, duration):
    """Explicit Rust, otherwise NumPy when installed, then the scalar reference."""
    binary = os.environ.get("STUDIO_RUST_MIXER")
    if not binary:
        numpy = None
        if clips and os.environ.get("STUDIO_NUMPY_MIXER", "1") != "0":
            try:
                import numpy
            except ImportError:
                pass
        write_track(path, clips, duration, numpy=numpy)
        return "numpy" if numpy is not None else "python"
    frames = max(1, math.ceil(duration * RATE))
    # Wire format: magic, frame count, clip count, then start/count/PCM16LE.
    # Keep the output temporary on the same filesystem for an atomic publish.
    path = Path(path)
    with tempfile.TemporaryDirectory(prefix=".studio-mix-", dir=path.parent) as temp:
        manifest = Path(temp) / "clips.bin"
        output = Path(temp) / "track.wav"
        with manifest.open("wb") as stream:
            stream.write(struct.pack("<8sQQ", b"STMX0001", frames, len(clips)))
            for start, samples in clips:
                first = max(0, round(start * RATE))
                stream.write(struct.pack("<QQ", first, len(samples)))
                if sys.byteorder != "little":
                    samples = array.array("h", samples)
                    samples.byteswap()
                stream.write(samples.tobytes())
        result = subprocess.run([binary, str(manifest), str(output)], capture_output=True, text=True)
        if result.returncode:
            raise RuntimeError(f"Rust audio mixer failed: {result.stderr[-1000:]}")
        with wave.open(str(output), "rb") as audio:
            if (audio.getnchannels(), audio.getsampwidth(), audio.getframerate(), audio.getnframes()) != (2, 2, RATE, frames):
                raise RuntimeError("Rust audio mixer returned an invalid WAV.")
        if output.stat().st_size != 44 + frames * 4:
            raise RuntimeError("Rust audio mixer returned an incomplete WAV.")
        os.replace(output, path)
    return "rust"


def crossfade(samples, fade_frames=720):
    if not samples:
        return samples
    length = min(fade_frames, len(samples) // 2)
    faded = array.array("h", samples)
    for i in range(length):
        faded[i] = round(faded[i] * i / length)
        faded[-i - 1] = round(faded[-i - 1] * i / length)
    return faded


def file_hash(path):
    digest = hashlib.sha256()
    with open(path, "rb") as audio:
        for chunk in iter(lambda: audio.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


MODEL_IDS = {
    '4bit': 'mlx-community/VoxCPM2-4bit',
    '8bit': 'mlx-community/VoxCPM2-8bit',
}
MODE_DEFAULTS = {
    'fast': ('4bit', 5),
    'quality': ('8bit', 7),
    'adaptive': ('4bit', 7),
}


GGUF_MODEL = 'VoxCPM2-GGUF-Q8_0/169f64d-76819dd-continuation-v1'


def model_config(profile, mode='fast'):
    if mode not in MODE_DEFAULTS:
        raise RuntimeError('Chế độ VoxCPM2 không hợp lệ.')
    default_model, default_steps = MODE_DEFAULTS[mode]
    selected = str(profile.get('model') or 'auto').lower()
    linux = sys.platform.startswith('linux')
    if linux:
        if selected == '4bit':
            raise RuntimeError('Ubuntu dùng VoxCPM2 GGUF Q8. Chọn Auto hoặc 8-bit cho speaker.')
        default_model = '8bit'
    selected = default_model if selected in ('', 'auto') else selected
    if selected not in MODEL_IDS:
        raise RuntimeError('Speaker chọn model VoxCPM2 không hợp lệ.')
    try:
        steps = int(profile.get('inferenceTimesteps', default_steps))
        cfg = float(profile.get('cfgValue', 2.0))
    except (TypeError, ValueError):
        raise RuntimeError('Tham số inference VoxCPM2 không hợp lệ.') from None
    if not 1 <= steps <= 30 or not math.isfinite(cfg) or not 0 < cfg <= 10:
        raise RuntimeError('Tham số inference VoxCPM2 ngoài giới hạn.')
    return {'model': GGUF_MODEL if linux else MODEL_IDS[selected], 'model_key': selected, 'inference_timesteps': steps, 'cfg_value': cfg}


def filter_confirmed_non_speech(cues, skipped_initial=0):
    speech = []
    skipped = int(skipped_initial)
    for cue in cues:
        if cue.get('groundTruthReviewed') is True and cue.get('groundTruthStatus') == 'no_speech':
            skipped += 1
        else:
            speech.append(cue)
    if skipped < 0:
        raise RuntimeError('Số câu không lời không hợp lệ.')
    return speech, skipped


def cache_key(profile_id, text, reference_audio_hash='', reference_text='', model='mlx-community/VoxCPM2-4bit', inference_timesteps=7, cfg_value=2.0):
    transcript_hash = hashlib.sha256(reference_text.strip().encode("utf-8")).hexdigest()
    raw = f"{model}\0{profile_id}\0{reference_audio_hash}\0{transcript_hash}\0{inference_timesteps}\0{cfg_value}\0{text.strip()}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def generate_clone(model, text, reference_audio, reference_text, inference_timesteps=7, cfg_value=2.0):
    if not reference_audio or not Path(reference_audio).is_file() or not reference_text.strip():
        raise RuntimeError("Thiếu reference audio hoặc transcript để clone giọng.")
    return next(iter(model.generate(
        text=text,
        ref_audio=reference_audio,
        ref_text=reference_text,
        inference_timesteps=inference_timesteps,
        cfg_value=cfg_value,
    )))


class ModelStore:
    """Single resident model; never hold 4-bit and 8-bit simultaneously."""
    def __init__(self):
        self.name = None
        self.model = None

    def acquire(self, name, loader):
        reused = self.name == name and self.model is not None
        if not reused:
            self.clear()
            self.model = loader(name)
            self.name = name
        return self.model, reused

    def clear(self):
        if self.name == GGUF_MODEL and self.model is not None:
            self.model.close()
        self.model = None
        self.name = None
        gc.collect()
        if "mlx.core" in sys.modules:
            sys.modules["mlx.core"].clear_cache()


def checked_samples(path):
    samples = read_clip(path)
    # Short circuit as soon as any sample meets the existing audibility threshold.
    if not any(abs(value) >= 100 for value in samples):
        raise RuntimeError("Không có âm thanh đọc được.")
    return samples


def normalize_clip(ffmpeg, raw, normalized, cache):
    """Only resample if the actual WAV format requires it. Publish validated PCM atomically."""
    try:
        with wave.open(str(raw), 'rb') as audio:
            direct = (audio.getnchannels(), audio.getsampwidth(), audio.getframerate(),
                      audio.getcomptype()) == (1, 2, RATE, "NONE")
    except (wave.Error, EOFError):
        direct = False  # AIFF from say, float WAV, etc.
    source = raw
    if not direct:
        run([ffmpeg, '-nostdin', '-y', '-v', 'error', '-i', str(raw), '-ac', '1',
             '-ar', str(RATE), '-c:a', 'pcm_s16le', str(normalized)])
        source = normalized
    samples = checked_samples(source)
    if cache:
        with tempfile.NamedTemporaryFile(dir=cache.parent, prefix=cache.stem + '-',
                                         suffix='.part.wav', delete=False) as f:
            temp = Path(f.name)
        try:
            shutil.copyfile(source, temp)
            os.replace(temp, cache)
        finally:
            temp.unlink(missing_ok=True)
    return samples, source, direct


def fit_clips(batch, folder, ffmpeg, engine, say, voice, cached):
    """CPU only. One clip may serve multiple cues with different target windows."""
    task = batch[0]
    index = task['index']
    prefix = folder / f"{index:05d}"
    raw = prefix.with_suffix('.aiff' if engine == 'linh' else '.raw.wav')
    normalized = prefix.with_suffix('.wav')
    norm_time = 0.0
    direct = False
    if cached is None:
        started = time.perf_counter()
        if engine == 'linh':
            run([say, "-v", voice, "-r", "190", "-o", str(raw), task['text']])
        try:
            samples, source, direct = normalize_clip(ffmpeg, raw, normalized, task.get('cache'))
        except (RuntimeError, EOFError, wave.Error) as error:
            raise RuntimeError(f"Câu {index} không có âm thanh đọc được.") from error
        norm_time = time.perf_counter() - started
    else:
        samples, source = cached, task['cache']

    fitting = time.perf_counter()
    fitted = {}
    clips = []
    fast = prefix.with_suffix('.fast.wav')
    for cue in batch:
        index = cue['index']
        window = max(0.15, cue['end'] - cue['start'])
        speed = len(samples) / (RATE * window)
        if speed > (1.5 if engine == "voxcpm2-multi" else 2.0):
            raise RuntimeError(f"Cue {index} dài hơn thời lượng phụ đề. Hãy rút gọn hoặc dịch lại câu thoại trước khi tăng tốc giọng.")
        tempo = f"{speed:.5f}" if speed > 1.04 else None
        if tempo not in fitted:
            audio = samples
            if tempo:
                run([ffmpeg, "-nostdin", "-y", "-v", "error", "-i", str(source),
                     "-af", f"atempo={tempo}", "-ac", "1", "-ar", str(RATE),
                     "-c:a", "pcm_s16le", str(fast)])
                audio = checked_samples(fast)
            fitted[tempo] = crossfade(audio)
        if tempo and len(fitted[tempo]) > RATE * window * 1.04:
            raise RuntimeError(f"Cue {index} không thể căn vừa thời lượng. Hãy rút gọn câu dịch rồi thử lại.")
        clips.append((index, cue['start'], fitted[tempo]))
    for path in (raw, normalized, fast):
        path.unlink(missing_ok=True)
    return clips, norm_time, time.perf_counter() - fitting, direct


class ClipPipeline:
    """Bound raw WAVs and pending work, and restore cue order across model groups."""

    def __init__(self, pool, workers, count, *settings):
        self.pool = pool
        self.limit = workers * 2
        self.settings = settings
        self.pending = set()
        self.clips = [None] * count
        self.completed = self.direct = 0
        self.normalization = self.fitting = 0.0

    def collect(self, future):
        self.pending.remove(future)
        clips, norm, fit, direct = future.result()
        self.direct += int(direct)
        self.normalization += norm
        self.fitting += fit
        for index, start, audio in clips:
            self.clips[index - 1] = (start, audio)
        self.completed += len(clips)
        print(f"STUDIO_PROGRESS={round(self.completed / len(self.clips) * 100)}", flush=True)

    def make_room(self):
        # Do not stall a free worker behind an earlier slow atempo process.
        done = {job for job in self.pending if job.done()}
        if not done and len(self.pending) >= self.limit:
            done, _ = wait(self.pending, return_when=FIRST_COMPLETED)
        for future in done:
            self.collect(future)

    def submit(self, batch, cached=None):
        self.make_room()
        self.pending.add(self.pool.submit(fit_clips, batch, *self.settings, cached))

    def finish(self):
        started = time.perf_counter()
        for future in tuple(self.pending):
            self.collect(future)
        return time.perf_counter() - started


def generate_group(name, batches, pipeline, store, audits, folder):
    """Serialize inference while CPU fitting overlaps the next cue."""
    started = time.perf_counter()
    encoder = None
    gguf = name == GGUF_MODEL
    if gguf:
        from linux_voice import GGUFVoice, read_reference
        model, reused = store.acquire(name, GGUFVoice)
        hits_before = model.hits
        references = {}
    else:
        from voxcpm_runtime import reference_encoder
        import mlx.core as mx
        from mlx_audio.audio_io import write as audio_write
        from mlx_audio.tts.utils import load_model
        mx.reset_peak_memory()
        try:
            model, reused = store.acquire(name, load_model)
            if not reused and os.environ.get("STUDIO_VOXCPM_COMPILE") == "1":
                model.compile_model()
        except Exception as error:
            store.clear()
            raise RuntimeError(f"Không thể nạp {name}; không tự chuyển sang model khác.") from error
        if os.environ.get("STUDIO_REFERENCE_CACHE") == "1":
            encoder = reference_encoder(model, mx.eval)
    load_seconds = time.perf_counter() - started
    generated_seconds = synthesis = 0.0
    generation_started = time.perf_counter()
    for batch in batches:
        task = batch[0]
        index = task['index']
        pipeline.make_room()
        raw = folder / f"{index:05d}.raw.wav"
        try:
            started = time.perf_counter()
            if gguf:
                key = task['reference_hash']
                if key not in references:
                    references[key] = read_reference(task['profile']['referenceAudio'])
                generated_seconds += model.generate(task, references[key], raw)
            else:
                result = generate_clone(
                    encoder.for_task(task) if encoder else model,
                    task['text'], task['profile']['referenceAudio'], task['reference_text'],
                    task['config']['inference_timesteps'], task['config']['cfg_value'])
                audio_write(str(raw), result.audio, result.sample_rate)
                generated_seconds += len(result.audio) / result.sample_rate
                del result
            synthesis += time.perf_counter() - started
        except Exception as error:
            raise RuntimeError(f"VoxCPM2 lỗi khi tạo câu phụ đề {index} bằng {name}.") from error
        pipeline.submit(batch)
        audits[task['profile']['id']]['generation_calls'] += 1
    info = encoder.encode.cache_info() if encoder else None
    hits = model.hits - hits_before if gguf else (info.hits if info else 0)
    return {
        'model': name, 'load_seconds': round(load_seconds, 3), 'model_reused': reused,
        'generation_seconds': round(time.perf_counter() - generation_started, 3),
        'synthesis_seconds': round(synthesis, 3), 'generated_audio_seconds': round(generated_seconds, 3),
        'synthesis_rtf': round(synthesis / generated_seconds, 5) if generated_seconds else None,
        'reference_cache_enabled': gguf or bool(encoder), 'reference_cache_hits': hits,
        'reference_cache_misses': len(batches) - hits if gguf else (info.misses if info else 0),
        'compile_requested': not gguf and os.environ.get("STUDIO_VOXCPM_COMPILE") == "1",
        'generation_calls': len(batches),
        'inference_timesteps': sorted({b[0]['config']['inference_timesteps'] for b in batches}),
        'cfg_values': sorted({b[0]['config']['cfg_value'] for b in batches}),
        'metal_peak_bytes': 0 if gguf else int(mx.get_peak_memory()),
        'device': model.device if gguf else 'metal',
    }


def main():
    if len(sys.argv) != 4:
        raise RuntimeError("Thiếu đường dẫn dữ liệu lồng tiếng.")
    manifest_path, output_path = map(Path, sys.argv[1:3])
    create_audio(manifest_path, output_path, sys.argv[3])


def create_audio(manifest_path, output_path, engine, model_store=None):
    manifest_path, output_path = Path(manifest_path), Path(output_path)
    data = json.loads(manifest_path.read_text(encoding="utf-8"))
    cues, skipped_no_speech = filter_confirmed_non_speech(data.get("cues", []), data.get("skippedNoSpeechCues", 0))
    duration = float(data.get("duration", 0))
    if (not cues and skipped_no_speech == 0) or not math.isfinite(duration) or duration <= 0:
        raise RuntimeError("Không có câu thoại được duyệt hoặc video không hợp lệ.")
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("Không tìm thấy FFmpeg để tạo giọng đọc.")
    if engine not in ("voxcpm2", "voxcpm2-multi", "linh"):
        raise RuntimeError("Engine lồng tiếng không hợp lệ.")
    multi = engine == "voxcpm2-multi"
    started = time.perf_counter()
    cpu_started = resource.getrusage(resource.RUSAGE_SELF)
    tts_mode = data.get("ttsMode", "fast")
    profiles = data.get("profiles", {}) if multi else {}
    cache_dir = Path(data.get("cacheDir", "")) if multi else None
    if multi and (not isinstance(profiles, dict) or not str(data.get("cacheDir", ""))):
        raise RuntimeError("Thiếu voice profile hoặc thư mục cache.")
    if engine == "linh":
        say = shutil.which("say") or "/usr/bin/say"
        if not Path(say).is_file():
            raise RuntimeError("Không tìm thấy giọng đọc macOS (say).")
        voice = os.environ.get("STUDIO_TTS_VOICE", "Linh")
    else:
        say = voice = None

    audits = {}
    reference_hashes = {}
    tasks = []
    for index, cue in enumerate(cues, start=1):
        text = str(cue.get("text", "")).strip()
        try:
            start, end = float(cue.get("start", 0)), float(cue.get("end", 0))
        except (TypeError, ValueError):
            raise RuntimeError(f"Câu {index} có timestamp không hợp lệ.") from None
        if not text or not math.isfinite(start) or not math.isfinite(end) or start < 0 or end <= start or end > duration:
            raise RuntimeError(f"Câu {index} trống hoặc có timestamp ngoài video; không bỏ qua câu thoại.")
        if engine == "linh":
            tasks.append({'index': index, 'cue': cue, 'text': text, 'start': start, 'end': end})
            continue
        profile = profiles.get(str(cue.get("speakerId", ""))) if multi else {
            'id': 'manual', 'referenceAudio': data.get('referenceAudio'),
            'referenceText': str(data.get('referenceText', '')).strip(),
            'model': data.get('speakerModel', 'auto'),
        }
        if not profile or not profile.get("id") or not profile.get("referenceAudio") or not Path(profile.get("referenceAudio", "")).is_file() or not str(profile.get("referenceText", "")).strip():
            raise RuntimeError("Có câu thoại chưa ánh xạ tới voice profile đã duyệt hoặc thiếu reference.")
        config = model_config(profile, tts_mode)
        reference_text = str(profile["referenceText"]).strip()
        reference_path = str(Path(profile["referenceAudio"]).resolve())
        if reference_path not in reference_hashes:
            reference_hashes[reference_path] = file_hash(reference_path)
        reference_hash = reference_hashes[reference_path]
        if profile["id"] not in audits:
            audits[profile["id"]] = {
                "profile_id": profile["id"], "speaker_id": str(cue.get("speakerId", "")),
                "reference_audio_sha256": reference_hash,
                "reference_text_sha256": hashlib.sha256(reference_text.encode("utf-8")).hexdigest(),
                "reference_text_characters": len(reference_text),
                "conditioning": "VoxCPM2 GGUF prompt audio + transcript" if config["model"] == GGUF_MODEL else "VoxCPM2 reference audio (ref_text supplied for compatibility)",
                "models": [], "generation_calls": 0, "cache_hits": 0,
            }
        audit = audits[profile["id"]]
        if config["model"] not in audit["models"]:
            audit["models"].append(config["model"])
        parameters = {'inference_timesteps': config['inference_timesteps'], 'cfg_value': config['cfg_value']}
        cached = None
        if multi:
            # Experimental compiled kernels may differ numerically from eager MLX.
            model_key = config['model'] + ('/compiled-v1' if config['model'] != GGUF_MODEL and os.environ.get('STUDIO_VOXCPM_COMPILE') == '1' else '')
            digest = cache_key(profile['id'], text, reference_hash, reference_text, model_key, **parameters)
            cached = cache_dir / f"{profile['id']}-{digest}.wav"
        tasks.append({
            'index': index, 'cue': cue, 'text': text, 'start': start, 'end': end,
            'profile': profile, 'reference_text': reference_text, 'config': config,
            'cache': cached, 'reference_hash': reference_hash,
        })
    if multi:
        cache_dir.mkdir(parents=True, exist_ok=True)

    preparation_seconds = time.perf_counter() - started
    generation_stage_started = time.perf_counter()
    cache_hits = deduplicated_segments = generated_segments = 0
    model_metrics = []
    models_used = []
    store = model_store if model_store is not None else ModelStore()
    fit_workers = max(1, min(4, int(os.environ.get('STUDIO_FIT_WORKERS', '2'))))
    with tempfile.TemporaryDirectory(prefix="studio-tts-") as temp:
        folder = Path(temp)
        with ThreadPoolExecutor(max_workers=fit_workers) as pool:
            pipeline = ClipPipeline(pool, fit_workers, len(tasks), folder, ffmpeg, engine, say, voice)
            groups = {}
            for task in tasks:
                if engine == 'linh':
                    pipeline.submit([task])
                    continue
                name = task['config']['model']
                identity = task['cache'] or task['index']
                groups.setdefault(name, {}).setdefault(identity, []).append(task)

            fitting_seconds = 0.0
            for name, batches in groups.items():
                models_used.append(name)
                pending = []
                norm_before = pipeline.normalization
                for batch in batches.values():
                    task = batch[0]
                    cached = None
                    if task['cache'] and task['cache'].is_file():
                        try:
                            cached = checked_samples(task['cache'])
                        except (OSError, RuntimeError, EOFError, wave.Error, ValueError):
                            # Replace only after a fresh, readable WAV is ready.
                            pass
                    hits = len(batch)
                    if cached is None:
                        pending.append(batch)
                        hits -= 1
                        deduplicated_segments += hits
                    else:
                        pipeline.submit(batch, cached)
                    audits[task['profile']['id']]['cache_hits'] += hits
                    cache_hits += hits
                if pending:
                    try:
                        metrics = generate_group(name, pending, pipeline, store, audits, folder)
                    finally:
                        if model_store is None:
                            store.clear()
                    generated_segments += len(pending)
                    model_metrics.append(metrics)
                fitting_seconds += pipeline.finish()
                if pending:
                    metrics['normalization_overlaps_inference'] = True
                    metrics['normalization_seconds'] = round(pipeline.normalization - norm_before, 3)
            if engine == "linh":
                fitting_seconds += pipeline.finish()
        generation_stage_seconds = time.perf_counter() - generation_stage_started - fitting_seconds
        clips = pipeline.clips
        if pipeline.completed != len(cues) or any(clip is None for clip in clips):
            raise RuntimeError(f"Chỉ tạo được {pipeline.completed}/{len(cues)} câu thoại; không xuất video thiếu câu.")
        mixing_started = time.perf_counter()
        mixer_backend = write_track_selected(output_path, clips, duration)
        mixing_seconds = time.perf_counter() - mixing_started
    mx = sys.modules.get("mlx.core") if model_metrics else None
    for audit in audits.values():
        audit["reference_audio_passed_to_model"] = audit["generation_calls"] > 0
        audit["reference_text_passed_to_model"] = audit["generation_calls"] > 0
    cpu_finished = resource.getrusage(resource.RUSAGE_SELF)
    peak_rss = cpu_finished.ru_maxrss
    metrics = {
        "model": models_used[0] if len(models_used) == 1 else (models_used if multi else ["macOS say"]),
        "engine": engine, "tts_mode": tts_mode,
        "voice_clone": engine in ("voxcpm2", "voxcpm2-multi") and bool(audits),
        "hardware_arch": platform.machine(),
        "audio_duration_seconds": duration,
        "elapsed_seconds": round(time.perf_counter() - started, 3),
        "cpu_seconds": round((cpu_finished.ru_utime + cpu_finished.ru_stime) - (cpu_started.ru_utime + cpu_started.ru_stime), 3),
        "peak_rss_bytes": int(peak_rss if sys.platform == "darwin" else peak_rss * 1024),
        "metal_peak_bytes": max((row['metal_peak_bytes'] for row in model_metrics), default=0),
        "metal_active_bytes": int(mx.get_active_memory()) if mx is not None else 0,
        "generation_calls": generated_segments,
        "cache_hits": cache_hits,
        "deduplicated_segments": deduplicated_segments,
        "mixer_backend": mixer_backend,
        "fit_workers": fit_workers,
        "direct_pcm_clips": pipeline.direct,
        "cpu_task_seconds": {"normalization": round(pipeline.normalization, 3),
                             "fit_and_fade": round(pipeline.fitting, 3)},
        "fit_overlaps_generation": True,
        "persistent_worker": model_store is not None,
        "stage_seconds": {
            "preparation": round(preparation_seconds, 3),
            "generation_and_cache": round(generation_stage_seconds, 3),
            "fit_and_fade": round(fitting_seconds, 3),
            "mix": round(mixing_seconds, 3),
        },
        "models_used": models_used,
        "model_metrics": model_metrics,
        "speaker_references": list(audits.values()),
        "cues_expected": len(cues), "cues_in_output": len(clips), "cues_skipped_no_speech": skipped_no_speech,
    }
    metrics_path = Path(data.get("metricsPath") or str(output_path) + ".metrics.json")
    metrics_path.parent.mkdir(parents=True, exist_ok=True)
    metrics_path.write_text(json.dumps(metrics, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
