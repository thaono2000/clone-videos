#!/usr/bin/env python3
"""Transcribe local voice-reference candidates with one cached MLX Whisper model."""
import argparse
import json
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('manifest')
    parser.add_argument('output')
    parser.add_argument('--model', default='mlx-community/whisper-small-mlx')
    parser.add_argument('--language', default='auto')
    args = parser.parse_args()

    request = json.loads(Path(args.manifest).read_text(encoding='utf-8'))
    import mlx_whisper

    results = []
    for item in request.get('items', []):
        audio = Path(item['path'])
        if not audio.is_file():
            raise RuntimeError('Tệp mẫu ứng viên không tồn tại.')
        options = {'path_or_hf_repo': args.model, 'verbose': False, 'task': 'transcribe'}
        if args.language != 'auto':
            options['language'] = args.language
        result = mlx_whisper.transcribe(str(audio), **options)
        cues = [segment for segment in result.get('segments', []) if str(segment.get('text', '')).strip()]
        results.append({
            'candidate_id': str(item['candidate_id']),
            'candidate_key': str(item.get('candidate_key', item['candidate_id'])),
            'language': result.get('language', args.language),
            'transcript': ' '.join(str(segment.get('text', '')).strip() for segment in cues),
            'speech_seconds': round(sum(max(0.0, float(segment['end']) - float(segment['start'])) for segment in cues), 3),
        })
    Path(args.output).write_text(json.dumps({'results': results}, ensure_ascii=False), encoding='utf-8')


if __name__ == '__main__':
    main()
