#!/usr/bin/env python3
"""Local targeted ASR; decode each audio track once, seek small PCM windows."""
import argparse, json, math, subprocess, tempfile, wave
from pathlib import Path
from contextlib import ExitStack

def transcribe_targets(manifest, model, language):
    import mlx_whisper
    import numpy as np
    tracks=manifest.get('tracks') or {}
    if set(tracks)!={'source','vocals'}:raise ValueError('Hybrid ASR requires source and vocals')
    results=[];cache={};targets=manifest.get('targets') or []
    if not targets:return {'model':model,'language':language,'targets':[]}
    with tempfile.TemporaryDirectory(prefix='studio-asr-fast-') as temp, ExitStack() as stack:
        readers={}
        for name,original in tracks.items():
            if not Path(original).is_file():raise ValueError('Missing source/vocals track')
            pcm=Path(temp)/(name+'.wav')
            subprocess.run(['ffmpeg','-nostdin','-v','error','-y','-i',str(original),'-ac','1','-ar','16000','-c:a','pcm_s16le',str(pcm)],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
            readers[name]=stack.enter_context(wave.open(str(pcm),'rb'))
        for target in targets:
            start,end=float(target['start']),float(target['end'])
            if not math.isfinite(start) or not math.isfinite(end) or start<0 or end<=start:raise ValueError('Invalid targeted ASR timestamp')
            for track,f in readers.items():
                # Round to actual sample positions; offsets must match the samples sent to Whisper.
                first=min(f.getnframes(),round(max(0,start-0.35)*16000));last=min(f.getnframes(),round((end+0.35)*16000));offset=first/16000
                key=(track,first,last)
                if key not in cache:
                    f.setpos(first);audio=np.frombuffer(f.readframes(max(0,last-first)),dtype='<i2').astype(np.float32)/32768
                    opts={'path_or_hf_repo':model,'task':'transcribe','verbose':False,'word_timestamps':True,'condition_on_previous_text':False}
                    if language!='auto':opts['language']=language
                    decoded=mlx_whisper.transcribe(audio,**opts) if audio.size else {'segments':[],'language':language}
                    if len(cache)>=64:cache.pop(next(iter(cache)))
                    cache[key]=decoded
                decoded=cache[key];words=[]
                for seg in decoded.get('segments',[]):
                    for w in seg.get('words') or []:
                        text=str(w.get('word') or '').strip();a,b=w.get('start'),w.get('end')
                        if not text or not isinstance(a,(int,float)) or not isinstance(b,(int,float)) or not math.isfinite(a) or not math.isfinite(b) or b<=a:continue
                        a,b=offset+a,offset+b
                        if b>start and a<end:words.append({'word':text,'start':round(a,3),'end':round(b,3),'probability':w.get('probability')})
                # Do not reintroduce padded words when none intersects the target.
                transcript=''.join(w['word'] for w in words).strip()
                if not transcript:
                    transcript=' '.join(str(s.get('text') or '').strip() for s in decoded.get('segments',[]) if not s.get('words') and offset+float(s.get('start',0))>=start-0.03 and offset+float(s.get('end',0))<=end+0.03).strip()
                results.append({'index':int(target['index']),'track':track,'language':decoded.get('language',language),'transcript':transcript,'words':words})
    return {'model':model,'language':language,'targets':results}

def main():
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('manifest');p.add_argument('output');p.add_argument('--model',default='mlx-community/whisper-small-mlx');p.add_argument('--language',default='auto');a=p.parse_args()
    result=transcribe_targets(json.loads(Path(a.manifest).read_text(encoding='utf8')),a.model,a.language);out=Path(a.output);tmp=out.with_suffix(out.suffix+'.tmp');tmp.write_text(json.dumps(result,ensure_ascii=False),encoding='utf8');tmp.replace(out)
if __name__=='__main__':main()
