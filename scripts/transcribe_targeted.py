#!/usr/bin/env python3
"""Re-transcribe only flagged subtitle windows from original and Demucs vocals."""
import argparse
import json
import math
import subprocess
import tempfile
from pathlib import Path


def transcribe_targets(manifest, model, language):
    import mlx_whisper

    tracks = manifest.get('tracks') or {}
    if set(tracks) != {'source', 'vocals'}:
        raise ValueError('Hybrid ASR requires both source and vocals tracks.')
    for path in tracks.values():
        if not Path(path).is_file():
            raise ValueError('A source or vocals audio track is missing.')
    results = []
    with tempfile.TemporaryDirectory(prefix='studio-targeted-asr-') as temp:
        clip = Path(temp) / 'window.wav'
        for target in manifest.get('targets') or []:
            start, end = float(target['start']), float(target['end'])
            if not math.isfinite(start) or not math.isfinite(end) or start < 0 or end <= start:
                raise ValueError('Invalid targeted ASR timestamp.')
            padded_start = max(0.0, start - 0.35)
            padded_end = end + 0.35
            for track, audio in tracks.items():
                subprocess.run([
                    'ffmpeg', '-nostdin', '-v', 'error', '-y', '-ss', str(padded_start),
                    '-i', str(audio), '-t', str(padded_end - padded_start), '-ac', '1',
                    '-ar', '16000', '-c:a', 'pcm_s16le', str(clip),
                ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
                options = {
                    'path_or_hf_repo': model, 'task': 'transcribe', 'verbose': False,
                    'word_timestamps': True, 'condition_on_previous_text': False,
                }
                if language != 'auto':
                    options['language'] = language
                decoded = mlx_whisper.transcribe(str(clip), **options)
                words = []
                for segment in decoded.get('segments', []):
                    for word in segment.get('words') or []:
                        word_text = str(word.get('word') or '').strip()
                        word_start, word_end = word.get('start'), word.get('end')
                        if not word_text or not isinstance(word_start, (int, float)) or not isinstance(word_end, (int, float)) or word_end <= word_start:
                            continue
                        absolute_start, absolute_end = padded_start + float(word_start), padded_start + float(word_end)
                        if absolute_end >= start - 0.15 and absolute_start <= end + 0.15:
                            words.append({
                                'word': word_text, 'start': round(absolute_start, 3),
                                'end': round(absolute_end, 3),
                                'probability': word.get('probability'),
                            })
                transcript = ''.join(word['word'] for word in words).strip()
                if not transcript:
                    # Segment fallback is evidence only when the segment intersects the target.
                    transcript = ' '.join(str(item.get('text') or '').strip() for item in decoded.get('segments', []) if padded_start + float(item.get('start', 0)) < end and padded_start + float(item.get('end', 0)) > start).strip()
                results.append({
                    'index': int(target['index']), 'track': track,
                    'language': decoded.get('language', language),
                    'transcript': transcript, 'words': words,
                })
    return {'model': model, 'language': language, 'targets': results}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('manifest')
    parser.add_argument('output')
    parser.add_argument('--model', default='mlx-community/whisper-small-mlx')
    parser.add_argument('--language', default='auto')
    args = parser.parse_args()
    request = json.loads(Path(args.manifest).read_text(encoding='utf-8'))
    result = transcribe_targets(request, args.model, args.language)
    destination = Path(args.output)
    temporary = destination.with_name(destination.name + '.tmp')
    temporary.write_text(json.dumps(result, ensure_ascii=False), encoding='utf-8')
    temporary.replace(destination)


if __name__ == '__main__':
    main()
