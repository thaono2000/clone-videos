#!/usr/bin/env python3
"""Create a locally synthesized, subtitle-timed Vietnamese voice track."""
import array
import json
import math
import os
import platform
import resource
import shutil
import subprocess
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


def cache_key(profile_id, text, reference_audio_hash="", reference_text=""):
    transcript_hash = hashlib.sha256(reference_text.strip().encode("utf-8")).hexdigest()
    raw = f"mlx-community/VoxCPM2-4bit\0{profile_id}\0{reference_audio_hash}\0{transcript_hash}\0{text.strip()}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def generate_clone(model, text, reference_audio, reference_text):
    if not reference_audio or not Path(reference_audio).is_file() or not reference_text.strip():
        raise RuntimeError("Thiếu reference audio hoặc transcript để clone giọng.")
    return next(iter(model.generate(
        text=text,
        ref_audio=reference_audio,
        ref_text=reference_text,
        inference_timesteps=7,
        cfg_value=2.0,
    )))


def main():
    if len(sys.argv) != 4:
        raise RuntimeError("Thiếu đường dẫn dữ liệu lồng tiếng.")
    manifest_path, output_path = map(Path, sys.argv[1:3])
    engine = sys.argv[3]
    data = json.loads(manifest_path.read_text(encoding="utf-8"))
    cues = data.get("cues", [])
    duration = float(data.get("duration", 0))
    if not cues or duration <= 0:
        raise RuntimeError("SRT tiếng Việt trống hoặc video không hợp lệ.")
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("Không tìm thấy FFmpeg để tạo giọng đọc.")
    model = None
    say = None
    mx = None
    audits = {}
    cache_hits = 0
    generated_segments = 0
    started = time.perf_counter()
    cpu_started = resource.getrusage(resource.RUSAGE_SELF)
    multi = engine == "voxcpm2-multi"
    profiles = data.get("profiles", {}) if multi else {}
    cache_dir = Path(data.get("cacheDir", "")) if multi else None
    if engine == "voxcpm2" or multi:
        if multi:
            if not isinstance(profiles, dict) or not cache_dir:
                raise RuntimeError("Thiếu voice profile hoặc thư mục cache.")
            for cue in cues:
                profile = profiles.get(str(cue.get("speakerId", "")))
                if not profile or not profile.get("id") or not profile.get("referenceAudio") or not Path(profile.get("referenceAudio", "")).is_file() or not str(profile.get("referenceText", "")).strip():
                    raise RuntimeError("Có câu thoại chưa ánh xạ tới voice profile đã duyệt.")
                if profile["id"] not in audits:
                    profile["referenceAudioSHA256"] = file_hash(profile["referenceAudio"])
                    profile["referenceTextSHA256"] = hashlib.sha256(str(profile["referenceText"]).strip().encode("utf-8")).hexdigest()
                    audits[profile["id"]] = {
                        "profile_id": profile["id"],
                        "speaker_id": str(cue.get("speakerId", "")),
                        "reference_audio_sha256": profile["referenceAudioSHA256"],
                        "reference_text_sha256": profile["referenceTextSHA256"],
                        "reference_text_characters": len(str(profile["referenceText"]).strip()),
                        "reference_audio_passed_to_model": True,
                        "reference_text_passed_to_model": True,
                        "conditioning": "VoxCPM2 reference audio + exact transcript",
                        "generation_calls": 0,
                        "cache_hits": 0,
                    }
            cache_dir.mkdir(parents=True, exist_ok=True)
        else:
            reference_audio = data.get("referenceAudio")
            reference_text = str(data.get("referenceText", "")).strip()
            if not reference_audio or not Path(reference_audio).is_file() or not reference_text:
                raise RuntimeError("Thiếu file mẫu giọng đã chuẩn bị hoặc lời thoại mẫu.")
        reference_audio = data.get("referenceAudio")
        try:
            import mlx.core as mx
            from mlx_audio.audio_io import write as audio_write
            from mlx_audio.tts.utils import load_model
            model = load_model("mlx-community/VoxCPM2-4bit")
            mx.metal.reset_peak_memory()
        except Exception as error:
            raise RuntimeError("Không thể tải VoxCPM2. Kiểm tra npm run setup:voxcpm và kết nối tải model lần đầu.") from error
    elif engine == "linh":
        say = shutil.which("say") or "/usr/bin/say"
        if not Path(say).is_file():
            raise RuntimeError("Không tìm thấy giọng đọc macOS (say).")
        voice = os.environ.get("STUDIO_TTS_VOICE", "Linh")
    else:
        raise RuntimeError("Engine lồng tiếng không hợp lệ.")
    clips = []
    with tempfile.TemporaryDirectory(prefix="studio-tts-") as temp:
        folder = Path(temp)
        for index, cue in enumerate(cues, start=1):
            text = str(cue.get("text", "")).strip()
            start, end = float(cue.get("start", 0)), float(cue.get("end", 0))
            if not text or start < 0 or end <= start or start >= duration:
                continue
            raw_path, wav_path = folder / f"{index:05d}-raw.wav", folder / f"{index:05d}.wav"
            selected_engine = "voxcpm2" if multi else engine
            profile = profiles.get(str(cue.get("speakerId", "")), {}) if multi else {}
            reference_audio = profile.get("referenceAudio") if multi else data.get("referenceAudio")
            reference_text = str(profile.get("referenceText", "")).strip() if multi else str(data.get("referenceText", "")).strip()
            cached = cache_dir / f"{profile['id']}-{cache_key(profile['id'], text, profile.get('referenceAudioSHA256', ''), reference_text)}.wav" if multi else None
            if multi and cached.is_file():
                shutil.copyfile(cached, raw_path)
                cache_hits += 1
                audits[profile["id"]]["cache_hits"] += 1
            elif selected_engine == "voxcpm2":
                try:
                    result = generate_clone(model, text, reference_audio, reference_text)
                    audio_write(str(raw_path), result.audio, result.sample_rate)
                    generated_segments += 1
                    if multi:
                        audits[profile["id"]]["generation_calls"] += 1
                except Exception as error:
                    raise RuntimeError(f"VoxCPM2 lỗi khi tạo câu phụ đề {index}.") from error
            else:
                aiff = folder / f"{index:05d}.aiff"
                run([say, "-v", voice, "-r", "190", "-o", str(aiff), text])
                raw_path = aiff
            run([ffmpeg, "-nostdin", "-y", "-v", "error", "-i", str(raw_path), "-ac", "1", "-ar", str(RATE), "-c:a", "pcm_s16le", str(wav_path)])
            if multi and not cached.is_file():
                shutil.copyfile(wav_path, cached)
            samples = read_clip(wav_path)
            window = max(0.15, end - start)
            speed = len(samples) / (RATE * window)
            if speed > 1.04:
                limit = 1.5 if multi else 2.0
                if speed > limit:
                    raise RuntimeError(f"Cue {index} dài hơn thời lượng phụ đề. Hãy rút gọn hoặc dịch lại câu thoại trước khi tăng tốc giọng.")
                fast_path = folder / f"{index:05d}-fast.wav"
                run([ffmpeg, "-nostdin", "-y", "-v", "error", "-i", str(wav_path), "-af", f"atempo={speed:.5f}", "-ac", "1", "-ar", str(RATE), "-c:a", "pcm_s16le", str(fast_path)])
                samples = read_clip(fast_path)
                if len(samples) > RATE * window * 1.04:
                    raise RuntimeError(f"Cue {index} không thể căn vừa thời lượng. Hãy rút gọn câu dịch rồi thử lại.")
            clips.append((start, crossfade(samples)))
            if multi:
                print(f"STUDIO_PROGRESS={round(index / len(cues) * 100)}", flush=True)
    if not clips:
        raise RuntimeError("Không có câu phụ đề tiếng Việt để đọc.")
    write_track(output_path, clips, duration)
    cpu_finished = resource.getrusage(resource.RUSAGE_SELF)
    peak_rss = cpu_finished.ru_maxrss
    metrics = {
        "model": "mlx-community/VoxCPM2-4bit" if multi or engine == "voxcpm2" else "macOS say",
        "engine": engine,
        "voice_clone": engine in ("voxcpm2", "voxcpm2-multi"),
        "hardware_arch": platform.machine(),
        "audio_duration_seconds": duration,
        "elapsed_seconds": round(time.perf_counter() - started, 3),
        "cpu_seconds": round((cpu_finished.ru_utime + cpu_finished.ru_stime) - (cpu_started.ru_utime + cpu_started.ru_stime), 3),
        "peak_rss_bytes": int(peak_rss if sys.platform == "darwin" else peak_rss * 1024),
        "metal_peak_bytes": int(mx.metal.get_peak_memory()) if mx is not None else 0,
        "metal_active_bytes": int(mx.metal.get_active_memory()) if mx is not None else 0,
        "generation_calls": generated_segments,
        "cache_hits": cache_hits,
        "speaker_references": list(audits.values()),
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
