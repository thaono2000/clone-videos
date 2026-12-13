#!/usr/bin/env python3
"""Verify generated Vietnamese voice track before mux. Diagnostics, not ground truth."""
import argparse, json, math, re, subprocess, tempfile, wave, unicodedata
from pathlib import Path
import os

def normalized(text):
    return ''.join(c for c in unicodedata.normalize('NFC',str(text)).lower() if c.isalnum())

def similarity(expected, heard):
    a,b=normalized(expected),normalized(heard)
    if not a or not b:return 0.0
    row=list(range(len(b)+1))
    for i,c in enumerate(a,1):
        new=[i]
        for j,d in enumerate(b,1):new.append(min(row[j]+1,new[-1]+1,row[j-1]+(c!=d)))
        row=new
    return max(0.0,1-row[-1]/max(len(a),len(b)))

def verify(cues, duration, transcribe):
    rows=[]
    for i,c in enumerate(cues):
        start,end=float(c['start']),float(c['end']); reason=None
        if not math.isfinite(start) or not math.isfinite(end) or start<0 or end<=start or end>duration+0.03:reason='invalid_timing'
        elif end-start<0.5:reason='too_short_for_reliable_asr'
        elif any(j!=i and min(end,float(x['end']))-max(start,float(x['start']))>0.05 for j,x in enumerate(cues)):reason='overlapping_voice_review'
        row={'index':i,'cueId':c.get('cueId'),'sourceCueId':c.get('sourceCueId'),'start':start,'end':end,'expected':c['text']}
        if reason:row.update(status='review',reason=reason)
        else:
            heard=transcribe(start,end);score=similarity(c['text'],heard)
            row.update(heard=heard,similarity=round(score,4),status='pass' if score>=0.8 else 'review',reason=None if score>=0.8 else 'transcript_mismatch')
        rows.append(row)
    return {'total':len(rows),'pass':sum(r['status']=='pass' for r in rows),'review':sum(r['status']=='review' for r in rows),'rows':rows,'interpretation':'Whisper text agreement only; does not prove naturalness, speaker identity or translation fidelity.'}

def main():
    from verification_cache import TranscriptCache, pinned_model
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('manifest');p.add_argument('voice');p.add_argument('output');p.add_argument('--model',default='mlx-community/whisper-small-mlx');a=p.parse_args()
    manifest=json.loads(Path(a.manifest).read_text(encoding='utf8'));cues=manifest['cues'];duration=float(manifest['duration'])
    import numpy as np
    import mlx_whisper
    model_path, namespace = pinned_model(a.model) if os.environ.get('STUDIO_VERIFY_ASR_CACHE') == '1' else (a.model, None)
    cache = TranscriptCache(Path(a.output).with_suffix('.asr-cache.json'), namespace)
    with tempfile.TemporaryDirectory(prefix='verify-dub-') as d:
        path=Path(d)/'mono.wav';subprocess.run(['ffmpeg','-nostdin','-v','error','-y','-i',a.voice,'-ac','1','-ar','16000','-c:a','pcm_s16le',str(path)],check=True)
        with wave.open(str(path),'rb') as f:
            def transcribe(start,end):
                f.setpos(min(f.getnframes(),round(start*16000)))
                pcm=f.readframes(max(0,round((end-start)*16000)))
                def infer(raw):
                    samples=np.frombuffer(raw,dtype='<i2').astype(np.float32)/32768
                    result=mlx_whisper.transcribe(samples,path_or_hf_repo=model_path,language='vi',task='transcribe',verbose=False,condition_on_previous_text=False)
                    return str(result.get('text','')).strip()
                return cache.transcribe(pcm,infer)
            report=verify(cues,duration,transcribe)
    cache.save()
    report['asr_cache']={'hits':cache.hits,'inference_calls':cache.misses,'persistent':cache.path is not None}
    report['model']=a.model;target=Path(a.output);tmp=target.with_suffix(target.suffix+'.tmp');tmp.write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf8');tmp.replace(target)
    print(f"Post-clone ASR: {report['pass']}/{report['total']} pass; {report['review']} review")
if __name__=='__main__':main()
