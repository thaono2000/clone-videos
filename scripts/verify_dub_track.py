#!/usr/bin/env python3
"""Verify generated Vietnamese voice track before mux. Diagnostics, not ground truth."""
import argparse
import json
import math
import os
import subprocess
import tempfile
import unicodedata
import wave
from pathlib import Path


def normalized(text):
    return ''.join(c for c in unicodedata.normalize('NFC', str(text)).lower() if c.isalnum())


def similarity(expected, heard):
    a, b = normalized(expected), normalized(heard)
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    row = list(range(len(b) + 1))
    for i, c in enumerate(a, 1):
        new = [i]
        for j, d in enumerate(b, 1):
            new.append(min(row[j] + 1, new[-1] + 1, row[j-1] + (c != d)))
        row = new
    return max(0.0, 1 - row[-1] / max(len(a), len(b)))


def overlaps(times):
    """Find >50 ms intersections in O(n log n), including nested and unsorted cues."""
    intervals = sorted((start, end, i) for i, (start, end) in enumerate(times)
                       if end - start > 0.05 and math.isfinite(start) and math.isfinite(end))
    result = set()
    max_end = -math.inf
    for pos, (start, end, i) in enumerate(intervals):
        # Only the longest previous end and the earliest next start can matter.
        if min(max_end, end) - start > 0.05:
            result.add(i)
        if pos + 1 < len(intervals) and end - intervals[pos + 1][0] > 0.05:
            result.add(i)
        max_end = max(max_end, end)
    return result


def verify(cues, duration, transcribe, *, batch_size=1, transcribe_many=None):
    times = [(float(c['start']), float(c['end'])) for c in cues]
    conflict = overlaps(times)
    rows, eligible = [], []
    for i, (cue, (start, end)) in enumerate(zip(cues, times)):
        row = dict(index=i, cueId=cue.get('cueId'), sourceCueId=cue.get('sourceCueId'),
                   start=start, end=end, expected=cue['text'])
        rows.append(row)
        if not math.isfinite(start) or not math.isfinite(end) or start < 0 or end <= start or end > duration + 0.03:
            row.update(status='review', reason='invalid_timing')
        elif end - start < 0.5:
            row.update(status='review', reason='too_short_for_reliable_asr')
        elif i in conflict:
            row.update(status='review', reason='overlapping_voice_review')
        else:
            eligible.append(row)
    for offset in range(0, len(eligible), batch_size):
        group = eligible[offset:offset + batch_size]
        windows = [(row['start'], row['end']) for row in group]
        transcripts = transcribe_many(windows) if transcribe_many else [transcribe(*w) for w in windows]
        for row, heard in zip(group, transcripts, strict=True):
            score = similarity(row['expected'], heard)
            row.update(heard=heard, similarity=round(score, 4),
                       status='pass' if score >= 0.8 else 'review',
                       reason=None if score >= 0.8 else 'transcript_mismatch')
    passed = sum(r['status'] == 'pass' for r in rows)
    return {'total': len(rows), 'pass': passed, 'review': len(rows) - passed, 'rows': rows,
            'interpretation': 'Whisper text agreement only; does not prove naturalness, speaker identity or translation fidelity.'}


def simple_transcript(result, timestamp):
    """Only use a single complete, confident segment from the greedy first pass."""
    tokens = result.tokens
    if not (result.text.strip() and result.temperature == 0 and result.no_speech_prob <= 0.6
            and result.avg_logprob >= -1.0 and result.compression_ratio <= 2.4
            and len(tokens) >= 3 and timestamp <= tokens[0] < tokens[-1]
            and all(token < timestamp for token in tokens[1:-1])):
        return None
    return result.text.strip()


def decode_batch(samples, model_path):
    """Same per-cue mel preparation as mlx-whisper 0.4.3. Never concatenate speech."""
    import mlx.core as mx
    import mlx_whisper
    from mlx_whisper.transcribe import ModelHolder
    from mlx_whisper.audio import log_mel_spectrogram, N_FRAMES, N_SAMPLES, pad_or_trim
    from mlx_whisper.decoding import DecodingOptions
    from mlx_whisper.tokenizer import get_tokenizer
    if mlx_whisper.__version__ != '0.4.3':
        raise RuntimeError('Unverified MLX Whisper version')
    model = ModelHolder.get_model(model_path, mx.float16)
    tokenizer = get_tokenizer(model.is_multilingual, num_languages=model.num_languages,
                              language='vi', task='transcribe')
    mels = []
    for audio in samples:
        mel = log_mel_spectrogram(audio, n_mels=model.dims.n_mels, padding=N_SAMPLES)
        mels.append(pad_or_trim(mel[:-N_FRAMES], N_FRAMES, axis=-2).astype(mx.float16))
    results = model.decode(mx.stack(mels), DecodingOptions(language='vi', task='transcribe', prompt=[]))
    return [simple_transcript(result, tokenizer.timestamp_begin) for result in results]


class Verifier:
    def __init__(self, model_path):
        self.model_path = model_path
        self.batch_calls = self.fallbacks = self.single_calls = 0
        self.batch_error = None

    def infer(self, windows):
        # Full disk-cache hits need neither MLX imports nor a model load.
        import numpy as np
        import asr_runtime
        samples = [np.frombuffer(raw, dtype='<i2').astype(np.float32) / 32768 for raw in windows]
        texts = [None] * len(samples)
        if not asr_runtime.linux() and not self.batch_error and len(samples) > 1 and all(len(x) < 30 * 16000 for x in samples):
            self.batch_calls += 1
            try:
                result = decode_batch(samples, self.model_path)
                if len(result) != len(samples):
                    raise ValueError('Wrong MLX batch size')
                texts = result
            except Exception as error:
                # A runtime without batch support must still run every individual check.
                self.batch_error = type(error).__name__
            self.fallbacks += texts.count(None)
        for i, text in enumerate(texts):
            if text is None:
                self.single_calls += 1
                result = asr_runtime.transcribe(samples[i], path_or_hf_repo=self.model_path,
                                                language='vi', task='transcribe', verbose=None,
                                                condition_on_previous_text=False)
                texts[i] = str(result.get('text', '')).strip()
        return texts


def main():
    from verification_cache import TranscriptCache, pinned_model
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('manifest')
    parser.add_argument('voice')
    parser.add_argument('output')
    parser.add_argument('--model', default='mlx-community/whisper-small-mlx')
    args = parser.parse_args()
    manifest = json.loads(Path(args.manifest).read_text(encoding='utf8'))
    batch_size = max(1, min(4, int(os.environ.get('STUDIO_VERIFY_BATCH_SIZE', '1'))))
    import asr_runtime
    if asr_runtime.linux():
        batch_size = 1
    model_path, namespace = args.model, None
    if os.environ.get('STUDIO_VERIFY_ASR_CACHE') == '1':
        model_path, namespace = pinned_model(args.model)
    target = Path(args.output)
    suffix = '.asr-cache.json'
    if batch_size > 1:
        suffix = f'.batch-{batch_size}.asr-cache.json'
        if namespace:
            namespace += f':batch-v1:{batch_size}'
    cache = TranscriptCache(target.with_suffix(suffix), namespace)
    verifier = Verifier(model_path)
    with tempfile.TemporaryDirectory(prefix='verify-dub-') as folder:
        path = Path(folder) / 'mono.wav'
        subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-y', '-i', args.voice,
                        '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', str(path)], check=True)
        with wave.open(str(path), 'rb') as audio:
            def transcribe_many(windows):
                clips = []
                for start, end in windows:
                    audio.setpos(min(audio.getnframes(), round(start * 16000)))
                    clips.append(audio.readframes(round((end - start) * 16000)))
                return cache.transcribe_many(clips, verifier.infer)

            report = verify(manifest['cues'], float(manifest['duration']), None,
                            batch_size=batch_size, transcribe_many=transcribe_many)
    cache.save()
    report['asr_cache'] = dict(hits=cache.hits, unique_windows=cache.misses,
                               inference_calls=verifier.batch_calls + verifier.single_calls,
                               persistent=cache.path is not None, batch_size=batch_size,
                               batch_calls=verifier.batch_calls, fallback_windows=verifier.fallbacks,
                               batch_error=verifier.batch_error)
    report['model'] = asr_runtime.model_id(args.model)
    tmp = target.with_suffix(target.suffix + '.tmp')
    tmp.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf8')
    tmp.replace(target)
    print(f"Post-clone ASR: {report['pass']}/{report['total']} pass; {report['review']} review")


if __name__ == '__main__':
    main()
