#!/usr/bin/env python3
"""Local diarization and clean reference selection for one video."""
import array
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import wave
from pathlib import Path


def make_windows(speaker, turns, minimum=5.0, maximum=15.0):
    own = sorted((t for t in turns if t['speaker_id'] == speaker), key=lambda t: t['start'])
    windows = []
    # Bound candidates by complete speaker turns so long pauses don't dilute the sample.
    for first_index, first in enumerate(own):
        for last in own[first_index:]:
            start, end = first['start'], last['end']
            duration = end - start
            if duration > maximum:
                break
            if duration < minimum:
                continue
            if any(t['speaker_id'] != speaker and min(end, t['end']) - max(start, t['start']) > 0.05 for t in turns):
                continue
            speech = sum(max(0.0, min(end, t['end']) - max(start, t['start'])) for t in own if t['start'] < end and t['end'] > start)
            if speech < minimum:
                continue
            spans = [
                {'start': round(max(start, t['start']) - start, 3), 'end': round(min(end, t['end']) - start, 3)}
                for t in own if t['start'] < end and t['end'] > start
            ]
            windows.append({'start': round(start, 3), 'end': round(end, 3), 'duration': round(duration, 3), 'speech_seconds': round(speech, 3), 'speech_spans': spans})
    # Prefer speech-dense windows and keep temporal diversity so the UI can offer
    # genuinely different samples rather than several crops of one sentence.
    windows.sort(key=lambda item: (item['speech_seconds'] / item['duration'], -abs(item['duration'] - 10), -item['start']), reverse=True)
    selected = []
    for item in windows:
        start, end = item['start'], item['end']
        if any(
            (intersection := max(0.0, min(end, other['end']) - max(start, other['start'])))
            / max(0.001, end - start + other['end'] - other['start'] - intersection) > 0.85
            for other in selected
        ):
            continue
        selected.append(item)
        if len(selected) == 16:
            break
    return selected


def embedding_spans(speaker, turns, maximum=12.0, minimum_turn=0.22, start_turn=0):
    spans = []
    remaining = maximum
    own = sorted((t for t in turns if t.get('speaker_id') == speaker), key=lambda t: t['start'])
    for turn in own[max(0, int(start_turn)):]:
        start, end = float(turn['start']), float(turn['end'])
        duration = end - start
        if duration < minimum_turn or any(
            t.get('speaker_id') != speaker and min(end, t['end']) - max(start, t['start']) > 0.05
            for t in turns
        ):
            continue
        duration = min(duration, remaining)
        if duration < minimum_turn:
            break
        spans.append({'start': start, 'end': start + duration})
        remaining -= duration
        if remaining < minimum_turn:
            break
    return spans


def audio_quality(path, speech_seconds, overlaps=0.0, speech_spans=None):
    with wave.open(str(path), 'rb') as audio:
        if audio.getnchannels() != 1 or audio.getsampwidth() != 2:
            raise RuntimeError('Mẫu tham chiếu không phải WAV mono PCM 16-bit.')
        rate, frames = audio.getframerate(), audio.getnframes()
        samples = array.array('h')
        samples.frombytes(audio.readframes(frames))
    if sys.byteorder != 'little':
        samples.byteswap()
    duration = frames / rate
    peak = max((abs(x) for x in samples), default=0) / 32768
    rms = math.sqrt(sum((x / 32768) ** 2 for x in samples) / max(1, len(samples)))
    clipped = sum(abs(x) >= 32700 for x in samples) / max(1, len(samples))
    ranges = []
    for span in speech_spans or []:
        first = max(0, min(frames, round(float(span['start']) * rate)))
        last = max(first, min(frames, round(float(span['end']) * rate)))
        if last > first:
            ranges.append((first, last))
    ranges.sort()
    merged = []
    for first, last in ranges:
        if merged and first <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(last, merged[-1][1]))
        else:
            merged.append((first, last))
    speech_energy = speech_count = noise_energy = noise_count = 0
    cursor = 0
    for first, last in merged:
        speech_energy += sum(int(sample) ** 2 for sample in samples[first:last])
        speech_count += last - first
        noise_energy += sum(int(sample) ** 2 for sample in samples[cursor:first])
        noise_count += first - cursor
        cursor = max(cursor, last)
    noise_energy += sum(int(sample) ** 2 for sample in samples[cursor:])
    noise_count += max(0, frames - cursor)
    speech_rms = math.sqrt(speech_energy / max(1, speech_count)) / 32768
    noise_rms = math.sqrt(noise_energy / max(1, noise_count)) / 32768 if noise_count else 0.0
    snr_db = 20 * math.log10(max(speech_rms, 1e-6) / max(noise_rms, 1e-6)) if speech_count else None
    duration_score = max(0.0, 1.0 - abs(duration - 10.0) / 10.0)
    speech_ratio = min(1.0, max(0.0, speech_seconds / max(duration, 0.001)))
    clip_score = max(0.0, 1.0 - min(1.0, clipped * 100))
    overlap_score = max(0.0, 1.0 - min(1.0, overlaps / max(duration, 0.001)))
    snr_score = max(0.0, min(1.0, (snr_db or 0.0) / 30.0)) if snr_db is not None else 0.5
    score = round(100 * (0.25 * duration_score + 0.3 * speech_ratio + 0.15 * clip_score + 0.1 * overlap_score + 0.2 * snr_score))
    issues = []
    if duration < 5 or duration > 15: issues.append('duration')
    if speech_seconds < 5 or speech_ratio < 0.65: issues.append('too_little_speech')
    if clipped > 0.001: issues.append('clipping')
    if overlaps > 0.05: issues.append('overlap')
    if rms < 0.001 or peak < 0.005: issues.append('too_quiet')
    if snr_db is not None and snr_db < 8: issues.append('too_noisy')
    return {'score': score, 'issues': issues, 'duration': round(duration, 3), 'speech_seconds': round(speech_seconds, 3), 'speech_ratio': round(speech_ratio, 4), 'rms': round(rms, 5), 'speech_rms': round(speech_rms, 5), 'noise_rms': round(noise_rms, 5), 'snr_db': round(snr_db, 2) if snr_db is not None else None, 'peak': round(peak, 5), 'clipped_fraction': round(clipped, 6), 'overlap_seconds': round(overlaps, 3)}


def extract(path, destination, start, end):
    subprocess.run([
        'ffmpeg', '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-ss', f'{start:.3f}',
        '-i', str(path), '-t', f'{end - start:.3f}', '-vn', '-ac', '1', '-ar', '48000',
        '-c:a', 'pcm_s16le', str(destination),
    ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def extract_embedding_audio(audio_path, destination, spans):
    destination = Path(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='speaker-embedding-', dir=destination.parent) as folder:
        pieces = []
        for index, span in enumerate(spans):
            piece = Path(folder) / f'{index:03d}.wav'
            extract(audio_path, piece, span['start'], span['end'])
            with wave.open(str(piece), 'rb') as source:
                if source.getnchannels() != 1 or source.getsampwidth() != 2:
                    raise RuntimeError('Đoạn speaker embedding không phải WAV mono PCM 16-bit.')
                pieces.append((source.getframerate(), source.readframes(source.getnframes())))
        if not pieces:
            return 0.0
        rate = pieces[0][0]
        if any(piece_rate != rate for piece_rate, _ in pieces):
            raise RuntimeError('Tần số mẫu speaker embedding không đồng nhất.')
        silence = b'\0\0' * int(rate * 0.08)
        with wave.open(str(destination), 'wb') as output:
            output.setnchannels(1)
            output.setsampwidth(2)
            output.setframerate(rate)
            for index, (_, frames) in enumerate(pieces):
                output.writeframes(frames)
                if index + 1 < len(pieces):
                    output.writeframes(silence)
    return sum(span['end'] - span['start'] for span in spans)


def quantile(values, fraction):
    if not values:
        return 0.0
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, max(0, round((len(ordered) - 1) * fraction)))]


def detect_vad_segments(audio_path, segments, frame_ms=30):
    """Return lightweight frame-energy VAD coverage as supplemental evidence."""
    with wave.open(str(audio_path), 'rb') as audio:
        if audio.getsampwidth() != 2 or audio.getnchannels() not in (1, 2):
            raise RuntimeError('VAD audio must be 16-bit mono or stereo PCM.')
        rate, channels, total_frames = audio.getframerate(), audio.getnchannels(), audio.getnframes()
        frame = max(1, round(rate * frame_ms / 1000))
        output = []
        for item in segments:
            start, end = float(item['start']), float(item['end'])
            if not math.isfinite(start) or not math.isfinite(end) or start < 0 or end <= start:
                raise ValueError('Invalid VAD segment timestamp.')
            first_sample = min(total_frames, max(0, math.floor(start * rate)))
            last_sample = min(total_frames, max(first_sample, math.ceil(end * rate)))
            audio.setpos(first_sample)
            raw = array.array('h', audio.readframes(last_sample - first_sample))
            if sys.byteorder != 'little':
                raw.byteswap()
            mono = [sum(raw[index:index + channels]) / (32768 * channels) for index in range(0, len(raw), channels)]
            levels = []
            for offset in range(0, len(mono), frame):
                span = mono[offset:offset + frame]
                levels.append(math.sqrt(sum(value * value for value in span) / max(1, len(span))))
            q10, q50, q75 = quantile(levels, 0.10), quantile(levels, 0.50), quantile(levels, 0.75)
            threshold = max(0.002, q75 * (0.22 if q10 < q75 * 0.35 else 0.72), min(q50 * 1.8, q75 * 0.55))
            active = sum(level >= threshold for level in levels)
            output.append({'speechCoverage': round(active / max(1, len(levels)), 3), 'thresholdRms': round(threshold, 5), 'frameCount': len(levels)})
    return output


def select_reference(references, work_dir, index):
    ranked = sorted(references, key=lambda item: (not item.get('issues'), item['score']), reverse=True)
    kept = ranked[:5]
    for candidate_index, candidate in enumerate(kept):
        candidate['candidate_id'] = f'c{candidate_index:02d}'
    return kept


def stitched_reference(audio_path, speaker, turns, work_dir, index, group=0, start_turn=0):
    spans = embedding_spans(speaker, turns, maximum=12.0, start_turn=start_turn)
    speech_seconds = sum(span['end'] - span['start'] for span in spans)
    if speech_seconds < 5.0:
        return None
    path = Path(work_dir) / f'speaker-{index:02d}-reference-stitched-{group:02d}.wav'
    extract_embedding_audio(audio_path, path, spans)
    quality = audio_quality(path, speech_seconds)
    return {
        **quality,
        'start': round(min(span['start'] for span in spans), 3),
        'end': round(max(span['end'] for span in spans), 3),
        'source_spans': spans,
        'stitched': True,
        'path': str(path.resolve()),
    }


def speaker_device():
    if not sys.platform.startswith('linux'):
        return 'cpu'
    import torch
    mode = os.getenv('STUDIO_SPEAKER_DEVICE', os.getenv('STUDIO_DEVICE', 'auto'))
    if mode not in ('auto', 'cuda', 'cpu'):
        raise ValueError('STUDIO_SPEAKER_DEVICE phải là auto, cuda hoặc cpu.')
    if mode == 'cuda' and not torch.cuda.is_available():
        raise RuntimeError('Torch chưa có CUDA. Kiểm tra driver và npm run setup:speakers.')
    return 'cuda' if mode != 'cpu' and torch.cuda.is_available() else 'cpu'


def diarize(audio_path, output_dir):
    token = os.environ.get('HF_TOKEN') or os.environ.get('HUGGING_FACE_HUB_TOKEN')
    if not token:
        try:
            from huggingface_hub import get_token
            token = get_token()
        except Exception:
            token = None
    if not token:
        raise RuntimeError('Chưa đăng nhập Hugging Face. Hãy chấp nhận điều khoản pyannote Community-1 rồi chạy hf auth login trong Terminal.')
    import torch
    from pyannote.audio import Pipeline

    pipeline = Pipeline.from_pretrained('pyannote/speaker-diarization-community-1', token=token)
    device = speaker_device()
    if device == 'cuda':
        pipeline.to(torch.device(device))
    elif getattr(torch.backends, 'mps', None) and torch.backends.mps.is_available():
        try:
            pipeline.to(torch.device('mps'))
            device = 'mps'
        except Exception:
            pipeline.to(torch.device('cpu'))
    result = pipeline(str(audio_path))

    def serialize(annotation):
        turns = []
        if annotation is None:
            return turns
        for segment, _, label in annotation.itertracks(yield_label=True):
            start, end = float(segment.start), float(segment.end)
            if end > start:
                turns.append({'start': round(start, 3), 'end': round(end, 3), 'speaker_id': str(label)})
        return turns

    annotation = getattr(result, 'speaker_diarization', result)
    turns = serialize(annotation)
    exclusive_annotation = getattr(result, 'exclusive_speaker_diarization', None)
    exclusive_turns = serialize(exclusive_annotation)
    del pipeline, result, annotation
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    elif getattr(torch.backends, 'mps', None) and torch.backends.mps.is_available():
        torch.mps.empty_cache()
    return turns, exclusive_turns, device


def embeddings(speakers, output_dir):
    candidates = []
    for speaker in speakers:
        references = speaker.get('candidates') or ([speaker.get('reference')] if speaker.get('reference') else [])
        for reference in references:
            if reference.get('path'):
                candidates.append((speaker, reference, reference['path']))
        if not references and speaker.get('embedding_path'):
            candidates.append((speaker, None, speaker['embedding_path']))
    if not candidates:
        return
    import torch
    import torchaudio
    from speechbrain.inference.speaker import SpeakerRecognition

    cache = Path(os.environ.get('SPEECHBRAIN_CACHE', Path.home() / '.cache/speechbrain/spkrec-ecapa-voxceleb'))
    verifier = SpeakerRecognition.from_hparams(source='speechbrain/spkrec-ecapa-voxceleb', savedir=str(cache), run_opts={'device': speaker_device()})
    for speaker, reference, audio_path in candidates:
        signal, sample_rate = torchaudio.load(audio_path)
        if sample_rate != 16000:
            signal = torchaudio.functional.resample(signal, sample_rate, 16000)
        embedding = verifier.encode_batch(signal).detach().cpu().reshape(-1).tolist()
        vector = [round(float(value), 8) for value in embedding]
        if reference is None:
            speaker['embedding'] = vector
        else:
            reference['embedding'] = vector
            if reference is speaker.get('reference'):
                speaker['embedding'] = vector
    for speaker, _, _ in candidates:
        speaker['embedding_verified'] = bool(speaker.get('embedding') or any(c.get('embedding') for c in speaker.get('candidates', [])))
    del verifier
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    elif getattr(torch.backends, 'mps', None) and torch.backends.mps.is_available():
        torch.mps.empty_cache()


def embed_audio_spans(audio_path, spans):
    import torch
    import torchaudio
    from speechbrain.inference.speaker import SpeakerRecognition

    cache = Path(os.environ.get('SPEECHBRAIN_CACHE', Path.home() / '.cache/speechbrain/spkrec-ecapa-voxceleb'))
    verifier = SpeakerRecognition.from_hparams(source='speechbrain/spkrec-ecapa-voxceleb', savedir=str(cache), run_opts={'device': speaker_device()})
    waveform, sample_rate = torchaudio.load(str(audio_path))
    if waveform.size(0) > 1:
        waveform = waveform.mean(dim=0, keepdim=True)
    if sample_rate != 16000:
        waveform = torchaudio.functional.resample(waveform, sample_rate, 16000)
        sample_rate = 16000
    result = []
    for span in spans:
        start = max(0.0, float(span['start']) - 0.12)
        end = min(waveform.size(1) / sample_rate, float(span['end']) + 0.12)
        if end - start < 0.8:
            result.append(None)
            continue
        clip = waveform[:, int(start * sample_rate):int(end * sample_rate)]
        vector = verifier.encode_batch(clip).detach().cpu().reshape(-1).tolist()
        result.append([round(float(value), 8) for value in vector])
    del verifier
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    elif getattr(torch.backends, 'mps', None) and torch.backends.mps.is_available():
        torch.mps.empty_cache()
    return result


def compare_voice_pairs(pairs):
    import torch
    import torchaudio
    from speechbrain.inference.speaker import SpeakerRecognition

    cache = Path(os.environ.get('SPEECHBRAIN_CACHE', Path.home() / '.cache/speechbrain/spkrec-ecapa-voxceleb'))
    verifier = SpeakerRecognition.from_hparams(source='speechbrain/spkrec-ecapa-voxceleb', savedir=str(cache), run_opts={'device': speaker_device()})

    def encode(path):
        waveform, sample_rate = torchaudio.load(str(path))
        if waveform.size(0) > 1:
            waveform = waveform.mean(dim=0, keepdim=True)
        if sample_rate != 16000:
            waveform = torchaudio.functional.resample(waveform, sample_rate, 16000)
            sample_rate = 16000
        # Remove leading/trailing silence from the preview's timestamp-padded track.
        frame = int(sample_rate * 0.1)
        rms = waveform[:, :waveform.size(1) // frame * frame].reshape(1, -1, frame).pow(2).mean(dim=2).sqrt().squeeze(0)
        active = torch.where(rms > max(0.002, float(rms.max()) * 0.035))[0]
        if active.numel():
            first = max(0, int(active[0]) - 2) * frame
            last = min(waveform.size(1), (int(active[-1]) + 3) * frame)
            waveform = waveform[:, first:last]
        if waveform.size(1) < sample_rate * 2:
            raise RuntimeError('Mẫu giọng cần ít nhất 2 giây lời nói để đối chiếu ECAPA.')
        return verifier.encode_batch(waveform).detach().cpu().reshape(-1), round(waveform.size(1) / sample_rate, 3)

    results = []
    for pair in pairs:
        (left, reference_seconds), (right, clone_seconds) = encode(pair['reference']), encode(pair['clone'])
        similarity = float(torch.nn.functional.cosine_similarity(left.unsqueeze(0), right.unsqueeze(0)).item())
        results.append({
            'id': str(pair['id']),
            'method': 'SpeechBrain ECAPA-TDNN cosine similarity',
            'cosine_similarity': round(similarity, 5),
            'reference_seconds_used': reference_seconds,
            'clone_seconds_used': clone_seconds,
            'interpretation': 'Chỉ là chỉ báo embedding xuyên ngôn ngữ; cần nghe thử để xác nhận chất lượng và độ giống giọng.',
            'manual_listening_required': True,
        })
    del verifier
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    elif getattr(torch.backends, 'mps', None) and torch.backends.mps.is_available():
        torch.mps.empty_cache()
    return results


def compare_voice_files(reference_path, clone_path, output_path):
    result = compare_voice_pairs([{'id': 'single', 'reference': str(reference_path), 'clone': str(clone_path)}])[0]
    result.pop('id', None)
    Path(output_path).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    return result


def select_speaker_candidates(reference_audio, turns, work_dir):
    work_dir = Path(work_dir)
    work_dir.mkdir(parents=True, exist_ok=True)
    speaker_ids = sorted({turn['speaker_id'] for turn in turns})
    speakers = []
    for index, speaker_id in enumerate(speaker_ids):
        windows = make_windows(speaker_id, turns)
        references = []
        for candidate_index, window in enumerate(windows):
            sample_path = work_dir / f'speaker-{index:02d}-candidate-{candidate_index:02d}.wav'
            try:
                extract(reference_audio, sample_path, window['start'], window['end'])
            except subprocess.CalledProcessError as error:
                raise RuntimeError('Không thể trích mẫu giọng từ vocal stem.') from error
            references.append({**window, **audio_quality(sample_path, window['speech_seconds'], speech_spans=window['speech_spans']), 'path': str(sample_path.resolve())})
        if len(references) < 3 or any(reference['issues'] for reference in references):
            own_turn_count = sum(turn['speaker_id'] == speaker_id for turn in turns)
            step = max(1, own_turn_count // 5)
            existing_signatures = {tuple((round(span['start'], 2), round(span['end'], 2)) for span in reference.get('source_spans', [])) for reference in references}
            for group, start_turn in enumerate(range(0, own_turn_count, step)):
                if len(references) >= 16:
                    break
                stitched = stitched_reference(reference_audio, speaker_id, turns, work_dir, index, group, start_turn)
                if not stitched:
                    continue
                signature = tuple((round(span['start'], 2), round(span['end'], 2)) for span in stitched['source_spans'])
                if signature not in existing_signatures:
                    references.append(stitched)
                    existing_signatures.add(signature)
                if len(references) >= 16:
                    break
        kept = select_reference(references, work_dir, index)
        reference = kept[0] if kept else None
        speakers.append({'speaker_id': speaker_id, 'turn_count': sum(t['speaker_id'] == speaker_id for t in turns), 'reference': reference, 'candidates': kept, 'embedding': None})
    for index, speaker in enumerate(speakers):
        if speaker['reference']:
            continue
        spans = embedding_spans(speaker['speaker_id'], turns)
        if sum(span['end'] - span['start'] for span in spans) < 1.5:
            continue
        embedding_path = work_dir / f'speaker-{index:02d}-embedding.wav'
        for source in (reference_audio,):
            try:
                speech_seconds = extract_embedding_audio(source, embedding_path, spans)
                quality = audio_quality(embedding_path, speech_seconds)
            except (OSError, RuntimeError, subprocess.CalledProcessError):
                continue
            if quality['rms'] >= 0.001 and quality['peak'] >= 0.005:
                speaker['embedding_path'] = str(embedding_path.resolve())
                break
        if not speaker.get('embedding_path'):
            embedding_path.unlink(missing_ok=True)
    embeddings(speakers, work_dir)
    return speakers


def main():
    if len(sys.argv) == 6 and sys.argv[1] == 'select-candidates':
        reference_audio, turns_path, work_dir, output_path = map(Path, sys.argv[2:])
        turns = json.loads(turns_path.read_text(encoding='utf-8'))
        speakers = select_speaker_candidates(reference_audio, turns, work_dir)
        result = {'speaker_count': len(speakers), 'turns': turns, 'speakers': speakers, 'embedding_device': speaker_device(), 'speechbrain_verified': any(s.get('embedding_verified') for s in speakers)}
        temporary = output_path.with_name(output_path.name + '.tmp')
        temporary.write_text(json.dumps(result, ensure_ascii=False), encoding='utf-8')
        temporary.replace(output_path)
        return
    if len(sys.argv) == 5 and sys.argv[1] == 'compare-voices':
        compare_voice_files(*sys.argv[2:])
        return
    if len(sys.argv) == 4 and sys.argv[1] == 'compare-voices-batch':
        manifest_path, output_path = map(Path, sys.argv[2:])
        request = json.loads(manifest_path.read_text(encoding='utf-8'))
        results = compare_voice_pairs(request.get('pairs', []))
        temporary = output_path.with_name(output_path.name + '.tmp')
        temporary.write_text(json.dumps({'results': results}, ensure_ascii=False, indent=2), encoding='utf-8')
        temporary.replace(output_path)
        return
    if len(sys.argv) == 5 and sys.argv[1] == 'embed-segments':
        audio_path, input_path, output_path = map(Path, sys.argv[2:])
        request = json.loads(input_path.read_text(encoding='utf-8'))
        vectors = embed_audio_spans(audio_path, request.get('segments', []))
        temporary = output_path.with_name(output_path.name + '.tmp')
        temporary.write_text(json.dumps({'embeddings': vectors}), encoding='utf-8')
        temporary.replace(output_path)
        return
    if len(sys.argv) == 5 and sys.argv[1] == 'vad-segments':
        audio_path, input_path, output_path = map(Path, sys.argv[2:])
        request = json.loads(input_path.read_text(encoding='utf-8'))
        result = {'segments': detect_vad_segments(audio_path, request.get('segments', []))}
        temporary = output_path.with_name(output_path.name + '.tmp')
        temporary.write_text(json.dumps(result), encoding='utf-8')
        temporary.replace(output_path)
        return
    if len(sys.argv) == 4:
        audio_path, work_dir, output_path = map(Path, sys.argv[1:])
        reference_audio = audio_path
    elif len(sys.argv) == 5:
        audio_path, reference_audio, work_dir, output_path = map(Path, sys.argv[1:])
    else:
        raise RuntimeError('Cú pháp: speaker_pipeline.py diarization.wav [reference.wav] work-directory output.json')
    work_dir.mkdir(parents=True, exist_ok=True)
    turns, exclusive_turns, device = diarize(audio_path, work_dir)
    speakers = select_speaker_candidates(reference_audio, turns, work_dir)
    speaker_ids = sorted({turn['speaker_id'] for turn in turns})
    output = {'speaker_count': len(speaker_ids), 'turns': turns, 'exclusive_turns': exclusive_turns, 'exclusive_diarization_verified': bool(exclusive_turns), 'speakers': speakers, 'diarization_device': device, 'embedding_device': speaker_device(), 'pyannote_verified': True, 'speechbrain_verified': any(s.get('embedding_verified') for s in speakers)}
    temporary = output_path.with_name(output_path.name + '.tmp')
    temporary.write_text(json.dumps(output, ensure_ascii=False), encoding='utf-8')
    temporary.replace(output_path)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # Release the entire CUDA context before retrying the same stage once.
        if (sys.platform.startswith('linux') and isinstance(error, RuntimeError)
                and os.getenv('STUDIO_SPEAKER_DEVICE', os.getenv('STUDIO_DEVICE', 'auto')) == 'auto'
                and any(term in str(error).lower() for term in ('cuda', 'cudnn', 'cublas'))):
            print('Pyannote/ECAPA gặp lỗi GPU, thử lại trên CPU.', file=sys.stderr)
            os.environ['STUDIO_SPEAKER_DEVICE'] = 'cpu'
            os.execv(sys.executable, [sys.executable, *sys.argv])
        message = re.sub(r'https?://[^\s"\'<>]+', '[URL]', str(error))
        print(message, file=sys.stderr)
        sys.exit(1)
