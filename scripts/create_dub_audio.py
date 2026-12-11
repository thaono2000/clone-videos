#!/usr/bin/env python3
"""Create a locally synthesized, subtitle-timed Vietnamese voice track."""
import array
import gc
from concurrent.futures import ThreadPoolExecutor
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
        if sys.byteorder != "little":
            samples.byteswap()
        return samples


def write_track(path, clips, duration):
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
            mixed = [0] * count
            for first, last, samples in entries:
                left = max(offset, first)
                right = min(offset + count, last)
                source_start = left - first
                target_start = left - offset
                for i in range(right - left):
                    mixed[target_start + i] += samples[source_start + i]
            stereo = array.array("h")
            gain = min(1.0, 0.82 / max(1, len(entries)))
            for sample in mixed:
                value = max(-32768, min(32767, round(sample * gain)))
                stereo.extend((value, value))
            if sys.byteorder != "little":
                stereo.byteswap()
            output.writeframesraw(stereo.tobytes())


def write_track_selected(path, clips, duration):
    """Use the opt-in Rust mixer; never silently fall back after a native error."""
    binary = os.environ.get("STUDIO_RUST_MIXER")
    if not binary:
        write_track(path, clips, duration)
        return "python"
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


def model_config(profile, mode='fast'):
    if mode not in MODE_DEFAULTS:
        raise RuntimeError('Chế độ VoxCPM2 không hợp lệ.')
    default_model, default_steps = MODE_DEFAULTS[mode]
    selected = str(profile.get('model') or 'auto').lower()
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
    return {'model': MODEL_IDS[selected], 'model_key': selected, 'inference_timesteps': steps, 'cfg_value': cfg}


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
        self.model = None
        self.name = None
        gc.collect()
        if "mlx.core" in sys.modules:
            sys.modules["mlx.core"].metal.clear_cache()


def normalize_cache(ffmpeg, raw_path, cache_path):
    started = time.perf_counter()
    cache_tmp = cache_path.with_name(cache_path.stem + f'.{os.getpid()}.part.wav')
    try:
        run([ffmpeg, '-nostdin', '-y', '-v', 'error', '-i', str(raw_path), '-ac', '1', '-ar', str(RATE), '-c:a', 'pcm_s16le', str(cache_tmp)])
        if not read_clip(cache_tmp):
            raise RuntimeError('VoxCPM2 returned an empty segment.')
        os.replace(cache_tmp, cache_path)
        return time.perf_counter() - started
    finally:
        cache_tmp.unlink(missing_ok=True)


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
    if (not cues and skipped_no_speech == 0) or duration <= 0:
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
        say = None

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
                "reference_audio_passed_to_model": True, "reference_text_passed_to_model": True,
                "conditioning": "VoxCPM2 reference audio + exact transcript",
                "models": [], "generation_calls": 0, "cache_hits": 0,
            }
        audit = audits[profile["id"]]
        if config["model"] not in audit["models"]:
            audit["models"].append(config["model"])
        parameters = {'inference_timesteps': config['inference_timesteps'], 'cfg_value': config['cfg_value']}
        cached = None
        if multi:
            cached = cache_dir / f"{profile['id']}-{cache_key(profile['id'], text, reference_hash, reference_text, config['model'], **parameters)}.wav"
        tasks.append({
            'index': index, 'cue': cue, 'text': text, 'start': start, 'end': end,
            'profile': profile, 'reference_text': reference_text, 'config': config,
            'cache': cached, 'parameters': parameters,
        })
    if multi:
        cache_dir.mkdir(parents=True, exist_ok=True)

    preparation_seconds = time.perf_counter() - started
    generation_stage_started = time.perf_counter()
    clips = []
    cache_hits = 0
    deduplicated_segments = 0
    generated_segments = 0
    model_metrics = []
    models_used = []
    mx = None
    with tempfile.TemporaryDirectory(prefix="studio-tts-") as temp:
        folder = Path(temp)
        if engine != "linh":
            groups = {}
            for task in tasks:
                groups.setdefault(task['config']['model'], []).append(task)
            completed = 0
            for model_name, group in groups.items():
                if model_name not in models_used:
                    models_used.append(model_name)
                pending = []
                for task in group:
                    cache_path = task['cache']
                    if cache_path and cache_path.is_file():
                        try:
                            if not read_clip(cache_path):
                                raise RuntimeError("Empty cached audio")
                            task['audio_path'] = cache_path
                            cache_hits += 1
                            audits[task['profile']['id']]['cache_hits'] += 1
                            completed += 1
                            print(f"STUDIO_PROGRESS={round(completed / len(tasks) * 100)}", flush=True)
                            continue
                        except (OSError, RuntimeError, wave.Error):
                            cache_path.unlink(missing_ok=True)
                    pending.append(task)
                if not pending:
                    continue
                try:
                    import mlx.core as mx
                    from mlx_audio.audio_io import write as audio_write
                    from mlx_audio.tts.utils import load_model
                    mx.reset_peak_memory()
                    load_started = time.perf_counter()
                    if model_store is None:
                        model_instance, model_reused = load_model(model_name), False
                    else:
                        model_instance, model_reused = model_store.acquire(model_name, load_model)
                    load_seconds = time.perf_counter() - load_started
                except Exception as error:
                    raise RuntimeError(f"Không thể nạp {model_name}; không tự chuyển sang model khác.") from error
                generation_started = time.perf_counter()
                group_calls = 0
                synthesis_seconds = 0.0
                normalization_seconds = 0.0
                generated_paths = set()
                normalization_pool = ThreadPoolExecutor(max_workers=2)
                normalization_futures = []
                try:
                    for task in pending:
                        index = task['index']
                        raw_path = folder / f"{index:05d}-raw.wav"
                        # A repeated sentence with identical model/reference/parameters
                        # may have been generated earlier in this same group.
                        if task['cache'] and task['cache'] in generated_paths:
                            task['audio_path'] = task['cache']
                            cache_hits += 1
                            deduplicated_segments += 1
                            audits[task['profile']['id']]['cache_hits'] += 1
                            completed += 1
                            print(f"STUDIO_PROGRESS={round(completed / len(tasks) * 100)}", flush=True)
                            continue
                        try:
                            synthesis_started = time.perf_counter()
                            result = generate_clone(
                                model_instance, task['text'], task['profile']['referenceAudio'],
                                task['reference_text'], task['config']['inference_timesteps'],
                                task['config']['cfg_value'],
                            )
                            audio_write(str(raw_path), result.audio, result.sample_rate)
                            synthesis_seconds += time.perf_counter() - synthesis_started
                            if not raw_path.is_file() or raw_path.stat().st_size <= 44:
                                raise RuntimeError("VoxCPM2 returned an empty segment.")
                            if task['cache']:
                                # Overlap CPU resampling with the next GPU generation.
                                # Limit the queue so raw files and memory do not grow unchecked.
                                if len(normalization_futures) >= 4:
                                    normalization_seconds += normalization_futures.pop(0).result()
                                normalization_futures.append(normalization_pool.submit(
                                    normalize_cache, ffmpeg, raw_path, task['cache']))
                                task['audio_path'] = task['cache']
                                generated_paths.add(task['cache'])
                            else:
                                task['audio_path'] = raw_path
                            group_calls += 1
                            generated_segments += 1
                            audits[task['profile']['id']]['generation_calls'] += 1
                        except Exception as error:
                            raise RuntimeError(f"VoxCPM2 lỗi khi tạo câu phụ đề {index} bằng {model_name}.") from error
                        completed += 1
                        print(f"STUDIO_PROGRESS={round(completed / len(tasks) * 100)}", flush=True)
                    for future in normalization_futures:
                        normalization_seconds += future.result()
                finally:
                    normalization_pool.shutdown(wait=True, cancel_futures=True)
                    metal_peak = int(mx.get_peak_memory())
                    del model_instance
                    if model_store is None:
                        gc.collect()
                        mx.metal.clear_cache()
                group_config = group[0]['config']
                model_metrics.append({
                    'model': model_name, 'load_seconds': round(load_seconds, 3),
                    'model_reused': model_reused,
                    'generation_seconds': round(time.perf_counter() - generation_started, 3),
                    'synthesis_seconds': round(synthesis_seconds, 3),
                    'normalization_seconds': round(normalization_seconds, 3),
                    'normalization_overlaps_inference': True,
                    'generation_calls': group_calls, 'inference_timesteps': sorted({t['config']['inference_timesteps'] for t in group}),
                    'cfg_values': sorted({t['config']['cfg_value'] for t in group}), 'metal_peak_bytes': metal_peak,
                })

        generation_stage_seconds = time.perf_counter() - generation_stage_started
        fitting_started = time.perf_counter()
        def fit_task(task):
            index = task['index']
            cue = task['cue']
            raw_path, wav_path = folder / f"{index:05d}-raw.wav", folder / f"{index:05d}.wav"
            if engine == "linh":
                aiff = folder / f"{index:05d}.aiff"
                run([say, "-v", voice, "-r", "190", "-o", str(aiff), task['text']])
                run([ffmpeg, "-nostdin", "-y", "-v", "error", "-i", str(aiff), "-ac", "1", "-ar", str(RATE), "-c:a", "pcm_s16le", str(wav_path)])
            elif task.get('cache'):
                wav_path = task['audio_path']  # Cached PCM is already mono/48 kHz/16-bit.
            else:
                run([ffmpeg, "-nostdin", "-y", "-v", "error", "-i", str(task['audio_path']), "-ac", "1", "-ar", str(RATE), "-c:a", "pcm_s16le", str(wav_path)])
            samples = read_clip(wav_path)
            if not samples or max(abs(sample) for sample in samples) < 100:
                raise RuntimeError(f"Câu {index} không có âm thanh đọc được.")
            window = max(0.15, task['end'] - task['start'])
            speed = len(samples) / (RATE * window)
            if speed > 1.04:
                limit = 1.5 if engine == "voxcpm2-multi" else 2.0
                if speed > limit:
                    raise RuntimeError(f"Cue {index} dài hơn thời lượng phụ đề. Hãy rút gọn hoặc dịch lại câu thoại trước khi tăng tốc giọng.")
                fast_path = folder / f"{index:05d}-fast.wav"
                run([ffmpeg, "-nostdin", "-y", "-v", "error", "-i", str(wav_path), "-af", f"atempo={speed:.5f}", "-ac", "1", "-ar", str(RATE), "-c:a", "pcm_s16le", str(fast_path)])
                samples = read_clip(fast_path)
                if len(samples) > RATE * window * 1.04:
                    raise RuntimeError(f"Cue {index} không thể căn vừa thời lượng. Hãy rút gọn câu dịch rồi thử lại.")
            return (task['start'], crossfade(samples))

        # CPU/FFmpeg only: bounded concurrency, preserve the original cue order.
        fit_workers = max(1, min(4, int(os.environ.get('STUDIO_FIT_WORKERS', '2'))))
        if fit_workers == 1:
            clips = [fit_task(task) for task in tasks]
        else:
            with ThreadPoolExecutor(max_workers=fit_workers) as pool:
                clips = list(pool.map(fit_task, tasks))
        if len(clips) != len(cues):
            raise RuntimeError(f"Chỉ tạo được {len(clips)}/{len(cues)} câu thoại; không xuất video thiếu câu.")
        fitting_seconds = time.perf_counter() - fitting_started
        mixing_started = time.perf_counter()
        mixer_backend = write_track_selected(output_path, clips, duration)
        mixing_seconds = time.perf_counter() - mixing_started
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
        "metal_active_bytes": int(mx.metal.get_active_memory()) if mx is not None else 0,
        "generation_calls": generated_segments,
        "cache_hits": cache_hits,
        "deduplicated_segments": deduplicated_segments,
        "mixer_backend": mixer_backend,
        "fit_workers": fit_workers,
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
