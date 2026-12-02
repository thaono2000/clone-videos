#!/usr/bin/env python3
"""Evaluate benchmark outputs in separate processes using existing repo helpers."""
import argparse
import json
import subprocess
from pathlib import Path


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--reference',required=True);p.add_argument('--benchmark-dir',required=True);p.add_argument('--target-file',required=True);p.add_argument('--speaker-python',required=True);p.add_argument('--whisper-python',required=True);p.add_argument('--model',default='mlx-community/whisper-small-mlx');p.add_argument('--authorized',action='store_true')
    a=p.parse_args()
    if not a.authorized:p.error('Confirm authorization')
    root=Path(__file__).resolve().parents[1]; folder=Path(a.benchmark_dir).resolve(); reference=Path(a.reference).resolve()
    if not reference.is_file():p.error('Missing reference')
    report=json.loads((folder/'comparison.json').read_text()); target=Path(a.target_file).read_text().strip()
    import hashlib
    target_hash=hashlib.sha256(target.encode()).hexdigest()
    with reference.open('rb') as file: ref_hash=hashlib.file_digest(file,'sha256').hexdigest()
    items=[]
    for model in report:
        if model.get('status')=='failed':continue
        if model.get('reference_audio_sha256')!=ref_hash or model.get('target_text_sha256')!=target_hash:p.error('Reference/target differs from benchmark')
        for run in model['runs']:
            audio=(folder/run['file']).resolve()
            if audio.parent!=folder or not audio.is_file():p.error('Invalid output path')
            items.append({'candidate_id':audio.stem,'candidate_key':audio.stem,'path':str(audio)})
    if not items:p.error('No successful runs')
    # Import existing ECAPA helper in its own environment, then release it before Whisper.
    scores=folder/'ecapa-scores.json'; transcripts=folder/'whisper-scores.json'; manifest=folder/'whisper-input.json'
    if any(x.exists() for x in (scores,transcripts,manifest)):p.error('Score output already exists')
    pairs=[{'id':x['candidate_id'],'reference':str(reference),'clone':x['path']} for x in items]
    ecapa_code='import sys,json;from pathlib import Path;sys.path.insert(0,sys.argv[1]);from speaker_pipeline import compare_voice_pairs;Path(sys.argv[2]).write_text(json.dumps(compare_voice_pairs(json.loads(sys.argv[3])),ensure_ascii=False,indent=2))'
    subprocess.run([a.speaker_python,'-c',ecapa_code,str(root/'scripts'),str(scores),json.dumps(pairs)],check=True)
    manifest.write_text(json.dumps({'items':items},ensure_ascii=False))
    subprocess.run([a.whisper_python,str(root/'scripts/transcribe_candidates.py'),str(manifest),str(transcripts),'--model',a.model,'--language','vi'],check=True)
    print('ECAPA:',scores,'Whisper transcripts:',transcripts,'Compare with target:',target,'Manual listening still required.')

if __name__=='__main__': main()
