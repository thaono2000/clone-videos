#!/usr/bin/env python3
"""Run pinned local TalkNet-ASD on a selected authorized video interval.

This emits anonymous face-track activity only. Human calibration is required to
link a face track to an episode speaker ID; no identity is inferred here.
"""
import argparse
import hashlib
import json
import math
import os
import subprocess
import sys
import time
from pathlib import Path

PIN = "6d6821479af485e251c4991487e40573b42181b4"
MODEL = "TalkNet-ASD/TalkSet official pretrained model"

def sha256(path: Path) -> str:
    h=hashlib.sha256()
    with path.open('rb') as f:
        for b in iter(lambda:f.read(1024*1024),b''): h.update(b)
    return h.hexdigest()

def sigmoid(x: float) -> float:
    x=max(-40.0,min(40.0,x))
    return 1.0/(1.0+math.exp(-x))

def main() -> None:
    p=argparse.ArgumentParser()
    p.add_argument('--video',required=True,type=Path)
    p.add_argument('--start',required=True,type=float)
    p.add_argument('--duration',required=True,type=int)
    p.add_argument('--device',choices=['mps','cpu'],default='mps')
    p.add_argument('--output',type=Path)
    p.add_argument('--workdir',type=Path)
    a=p.parse_args()
    root=Path(__file__).resolve().parent.parent
    video=a.video.resolve()
    if not video.is_file() or a.start<0 or a.duration<1 or a.start!=int(a.start): raise SystemExit('Need an existing video, a whole-second start time, and a positive interval.')
    start=int(a.start)
    runtime=root/'.download-state/tools/talknet-asd-runtime'
    model=root/'.download-state/models/talknet/pretrain_TalkSet.model'
    if not (runtime/'demoTalkNet.py').is_file() or not model.is_file():
        raise SystemExit('Run npm run setup:asd first; TalkNet code and weights must be installed locally.')
    if subprocess.run(['git','-C',str(runtime),'rev-parse','HEAD'],capture_output=True,text=True).stdout.strip()!=PIN:
        raise SystemExit('TalkNet runtime is not at the pinned, reviewed commit.')
    media_hash=sha256(video)
    output=(a.output or Path(str(video)+'.asd.json')).resolve()
    workdir=(a.workdir or root/f'.download-state/dubbing/asd/{media_hash[:12]}-{start}-{a.duration}').resolve()
    if output.exists(): raise SystemExit(f'Refusing to overwrite {output}')
    workdir.mkdir(parents=True,exist_ok=True)
    input_dir=workdir/'input'; input_dir.mkdir(exist_ok=True)
    input_video=input_dir/'authorized-input.mp4'
    if not input_video.exists(): input_video.symlink_to(video)
    started=time.perf_counter()
    cmd=[sys.executable,'demoTalkNet.py','--videoName','authorized-input','--videoFolder',str(input_dir),'--pretrainModel',str(model),'--device',a.device,'--start',str(start),'--duration',str(a.duration),'--nDataLoaderThread','2']
    subprocess.run(cmd,cwd=runtime,check=True)
    elapsed=time.perf_counter()-started
    import numpy as np
    import pickle
    run_dir=input_dir/'authorized-input'
    with (run_dir/'pywork/tracks.pckl').open('rb') as f: tracks=pickle.load(f)
    with (run_dir/'pywork/scores.pckl').open('rb') as f: scores=pickle.load(f)
    windows=[]; summaries=[]
    for idx,(track,raw) in enumerate(zip(tracks,scores)):
        track_id=f'face-track-{idx:04d}'
        frames=np.asarray(track['track']['frame']).reshape(-1)
        logits=np.asarray(raw).reshape(-1)
        count=min(len(frames),len(logits))
        if not count: continue
        probs=[sigmoid(float(x)) for x in logits[:count]]
        active=[x for x in probs if x>=0.8]
        summaries.append({'trackId':track_id,'firstTime':round(start+float(frames[0])/25,3),'lastTime':round(start+float(frames[count-1]+1)/25,3),'frameCount':count,'activeFractionAt080':round(len(active)/count,4),'meanProbability':round(float(np.mean(probs)),4)})
        for frame,score in zip(frames[:count],probs):
            window_start=round(start+float(frame)/25,3)
            windows.append({'trackId':track_id,'start':window_start,'end':round(window_start+0.04,3),'score':round(score,5)})
    report={'schema':1,'mediaSha256':media_hash,'trackMappings':[],'windows':windows,'model':MODEL,'modelRepositoryCommit':PIN,'scoreTransform':'sigmoid of TalkNet raw active-speaker logit','device':a.device,'interval':{'start':start,'end':start+a.duration},'elapsedSeconds':round(elapsed,3),'tracks':summaries,'anonymousPreview':str(run_dir/'pyavi/video_out.avi'),'reviewRequired':'Map anonymous face tracks to episode speakers only after human visual/audio calibration; this output never assigns identity.'}
    output.parent.mkdir(parents=True,exist_ok=True)
    with output.open('x') as f: json.dump(report,f,ensure_ascii=False,indent=2)
    print(json.dumps({'output':str(output),'windowCount':len(windows),'trackCount':len(summaries),'device':a.device,'elapsedSeconds':round(elapsed,3),'preview':report['anonymousPreview']}))

if __name__=='__main__': main()
