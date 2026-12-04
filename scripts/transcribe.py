"""Local Apple Silicon ASR. Input/output paths are passed as arguments."""
import argparse, json
from pathlib import Path

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('audio'); parser.add_argument('output'); parser.add_argument('--model', default='mlx-community/whisper-small-mlx'); parser.add_argument('--language', default='auto'); parser.add_argument('--metadata', action='store_true')
    args = parser.parse_args()
    import mlx_whisper
    opts = {'path_or_hf_repo': args.model, 'verbose': False, 'task': 'transcribe', 'condition_on_previous_text': False}
    if args.language != 'auto': opts['language'] = args.language
    result = mlx_whisper.transcribe(args.audio, **opts)
    cues = [{'start': float(s['start']), 'end': float(s['end']), 'text': s['text'].strip()} for s in result['segments'] if s['text'].strip() and s['end'] > s['start']]
    output = {'language': result.get('language', args.language), 'cues': cues} if args.metadata else cues
    Path(args.output).write_text(json.dumps(output, ensure_ascii=False), encoding='utf-8')
if __name__ == '__main__': main()
