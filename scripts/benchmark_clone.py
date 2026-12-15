#!/usr/bin/env python3
"""Sequential 4/8-bit reference-conditioned local inference benchmark; no fallback."""
import argparse
import hashlib
import json
import resource
import subprocess
import sys
import time
from pathlib import Path

MODELS=('VoxCPM2-GGUF-Q8_0',) if sys.platform.startswith('linux') else ('mlx-community/VoxCPM2-4bit','mlx-community/VoxCPM2-8bit')

def digest(path):
    with open(path,'rb') as f: return hashlib.file_digest(f,'sha256').hexdigest()

def worker(model, reference, transcript, text, output, repetitions):
    if sys.platform.startswith('linux'):
        from linux_voice import GGUFVoice, read_reference
        pcm = read_reference(reference)
        started = time.perf_counter()
        engine = GGUFVoice(model)
        load_seconds = time.perf_counter() - started
        rows = []
        try:
            for i in range(repetitions):
                wav = output / f'Q8_0-{i + 1}.wav'
                task = dict(index=i + 1, text=text, reference_text=transcript,
                            config=dict(inference_timesteps=7, cfg_value=2.0))
                start = time.perf_counter()
                seconds = engine.generate(task, pcm, wav)
                elapsed = time.perf_counter() - start
                rows.append(dict(file=wav.name, inference_seconds=round(elapsed, 3),
                                 audio_seconds=round(seconds, 3), rtf=round(elapsed / seconds, 3)))
        finally:
            engine.close()
        return dict(model=model, device=engine.device, load_seconds=round(load_seconds, 3),
                    runs=rows, peak_rss_bytes=resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss * 1024,
                    reference_audio_sha256=digest(reference), reference_text_sha256=hashlib.sha256(transcript.encode()).hexdigest(),
                    target_text_sha256=hashlib.sha256(text.encode()).hexdigest(),
                    reference_conditioned=True, manual_listening_required=True)
    import mlx.core as mx
    from mlx_audio.audio_io import write
    from mlx_audio.tts.utils import load_model
    if mx.default_device().type != mx.DeviceType.gpu: raise RuntimeError('Apple GPU not selected')
    started=time.perf_counter(); mx.reset_peak_memory(); engine=load_model(model); load_seconds=time.perf_counter()-started
    rows=[]
    for i in range(repetitions):
        if hasattr(mx.random,'seed'): mx.random.seed(100+i)
        start=time.perf_counter(); result=next(iter(engine.generate(text=text,ref_audio=str(reference),ref_text=transcript,inference_timesteps=7,cfg_value=2.0)))
        mx.eval(result.audio)
        elapsed=time.perf_counter()-start
        wav=output/f'{model.rsplit("-",1)[-1]}-{i+1}.wav';write(str(wav),result.audio,result.sample_rate)
        seconds=int(result.audio.size)/result.sample_rate
        if seconds<=0 or not wav.is_file(): raise RuntimeError('Empty output')
        rows.append(dict(file=wav.name,inference_seconds=round(elapsed,3),audio_seconds=round(seconds,3),rtf=round(elapsed/seconds,3)))
    usage=resource.getrusage(resource.RUSAGE_SELF)
    return dict(model=model,load_seconds=round(load_seconds,3),runs=rows,peak_rss_bytes=usage.ru_maxrss*(1 if sys.platform=='darwin' else 1024),metal_peak_bytes=mx.get_peak_memory(),cpu_seconds=usage.ru_utime+usage.ru_stime,reference_audio_sha256=digest(reference),reference_text_sha256=hashlib.sha256(transcript.encode()).hexdigest(),target_text_sha256=hashlib.sha256(text.encode()).hexdigest(),reference_conditioned=True,manual_listening_required=True)

def main():
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('--reference',required=True);p.add_argument('--transcript-file',required=True);p.add_argument('--target-file',required=True);p.add_argument('--out',required=True);p.add_argument('--repetitions',type=int,default=3);p.add_argument('--authorized',action='store_true');p.add_argument('--worker',choices=MODELS)
    a=p.parse_args(); ref=Path(a.reference).resolve(); transcript=Path(a.transcript_file).read_text().strip(); text=Path(a.target_file).read_text().strip(); out=Path(a.out).resolve()
    if not a.authorized or not ref.is_file() or not transcript or not text or not 1<=a.repetitions<=5: p.error('Need authorized reference, exact transcript, target text and 1–5 repetitions')
    if a.worker:
        report=worker(a.worker,ref,transcript,text,out,a.repetitions); path=out/(a.worker.rsplit('-',1)[-1]+'.json');path.write_text(json.dumps(report,indent=2));return
    out.mkdir(parents=True,exist_ok=False)
    reports=[]
    for model in MODELS:
        cmd=[sys.executable,__file__,'--reference',str(ref),'--transcript-file',str(Path(a.transcript_file).resolve()),'--target-file',str(Path(a.target_file).resolve()),'--out',str(out),'--repetitions',str(a.repetitions),'--authorized','--worker',model]
        proc=subprocess.run(cmd)
        report=out/(model.rsplit('-',1)[-1]+'.json')
        reports.append(json.loads(report.read_text()) if proc.returncode==0 and report.is_file() else dict(model=model,status='failed',exit_code=proc.returncode))
    (out/'comparison.json').write_text(json.dumps(reports,indent=2)); print(json.dumps(reports,indent=2));sys.exit(int(any(r.get('status')=='failed' for r in reports)))

if __name__=='__main__': main()
