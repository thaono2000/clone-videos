#!/usr/bin/env python3
"""Run local Whisper in bounded clips to recover subtitle timing."""
import argparse
import json
import math
import wave
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('audio')
    parser.add_argument('output')
    parser.add_argument('--model', default='mlx-community/whisper-small-mlx')
    parser.add_argument('--language', default='auto')
    parser.add_argument('--chunk-seconds', type=float, default=30.0)
    parser.add_argument('--overlap-seconds', type=float, default=0.5)
    args = parser.parse_args()
    if args.chunk_seconds < 5 or args.overlap_seconds < 0 or args.overlap_seconds >= args.chunk_seconds / 2:
        raise ValueError('Khoảng chunk hoặc overlap không hợp lệ.')

    with wave.open(args.audio, 'rb') as source:
        duration = source.getnframes() / source.getframerate()
    import asr_runtime

    audio = args.audio
    if asr_runtime.linux() and duration:
        # Decode once. Passing a filename for every overlapping chunk re-reads the whole episode.
        from faster_whisper.audio import decode_audio
        audio = decode_audio(args.audio)
    segments = []
    count = math.ceil(duration / args.chunk_seconds)
    for index in range(count):
        start = max(0.0, index * args.chunk_seconds - args.overlap_seconds)
        end = min(duration, (index + 1) * args.chunk_seconds + args.overlap_seconds)
        options = {
            'path_or_hf_repo': args.model,
            'task': 'transcribe',
            'verbose': False,
            'word_timestamps': True,
            'condition_on_previous_text': False,
        }
        if args.language != 'auto':
            options['language'] = args.language
        offset = 0
        clip = audio
        if asr_runtime.linux():
            # Restrict mel feature extraction as well as decoding to this window.
            first = round(start * 16000)
            clip = audio[first:round(end * 16000)]
            if not clip.size:
                continue
            offset = first / 16000
        else:
            options['clip_timestamps'] = [start, end]
        result = asr_runtime.transcribe(clip, **options)
        for item in result.get('segments', []):
            text = str(item.get('text') or '').strip()
            item_start, item_end = offset + float(item.get('start', 0)), offset + float(item.get('end', 0))
            if text and item_end > item_start:
                words = []
                for word in item.get('words') or []:
                    word_text = str(word.get('word') or '').strip()
                    word_start, word_end = word.get('start'), word.get('end')
                    if word_text and isinstance(word_start, (int, float)) and isinstance(word_end, (int, float)) and word_end > word_start:
                        words.append({
                            'word': word_text,
                            'start': round(offset + float(word_start), 3),
                            'end': round(offset + float(word_end), 3),
                            'probability': word.get('probability'),
                        })
                segments.append({'start': item_start, 'end': item_end, 'text': text, 'words': words})

    segments.sort(key=lambda item: (item['start'], item['end']))
    deduplicated = []
    for segment in segments:
        normalized = ''.join(c for c in segment['text'].lower() if c.isalnum())
        duplicate = next((
            item for item in reversed(deduplicated[-12:])
            if ''.join(c for c in item['text'].lower() if c.isalnum()) == normalized
            and abs(item['start'] - segment['start']) <= args.overlap_seconds * 2 + 0.5
        ), None)
        if duplicate:
            if segment['end'] - segment['start'] > duplicate['end'] - duplicate['start']:
                duplicate.update(segment)
        else:
            deduplicated.append(segment)
    words = []
    for segment in deduplicated:
        for word in segment.get('words', []):
            normalized = ''.join(char.lower() for char in word['word'] if char.isalnum())
            duplicate = next((item for item in reversed(words[-16:])
                if ''.join(char.lower() for char in item['word'] if char.isalnum()) == normalized
                and abs(item['start'] - word['start']) <= args.overlap_seconds * 2 + 0.5), None)
            if duplicate:
                if word['end'] - word['start'] > duplicate['end'] - duplicate['start']:
                    duplicate.update(word)
            else:
                words.append(word)
    Path(args.output).write_text(json.dumps({
        'language': args.language,
        'segments': deduplicated,
        'words': words,
        'word_timestamp_count': len(words),
    }, ensure_ascii=False), encoding='utf-8')


if __name__ == '__main__':
    main()
