#!/usr/bin/env python3
"""Read-only checkpoint diagnostics and experimental speaker-first ASR (local)."""
import argparse
import collections
import json
import math
import sqlite3
import subprocess
import tempfile
import time
from pathlib import Path


def read_job(db_path, job_id):
    with sqlite3.connect(Path(db_path).resolve().as_uri() + '?mode=ro', uri=True) as db:
        row = db.execute('SELECT media, status, checkpoint FROM studio_jobs WHERE id=? AND kind=?', (job_id, 'dub-auto')).fetchone()
    if not row:
        raise ValueError('Automatic dubbing job not found')
    cp = json.loads(row[2])
    if not cp.get('cues'):
        raise ValueError('Job has no analyzed cues')
    return row[0], row[1], cp


def valid_span(row):
    try:
        return math.isfinite(row['start']) and math.isfinite(row['end']) and 0 <= row['start'] < row['end']
    except (KeyError, TypeError, ValueError):
        return False


def speaker(row):
    return row.get('speaker_id') or row.get('speakerId') or row.get('speaker')


def union_length(spans):
    total, end = 0., -math.inf
    for a, b in sorted(spans):
        total += max(0., b - max(a, end))
        end = max(end, b)
    return total


def coverage(cue, turns):
    spans = collections.defaultdict(list)
    for t in turns:
        if valid_span(t) and speaker(t):
            a, b = max(cue['start'], t['start']), min(cue['end'], t['end'])
            if b > a:
                spans[speaker(t)].append((a,b))
    duration = cue['end'] - cue['start']
    return {k:round(union_length(v)/duration,4) for k,v in spans.items()}


def diagnose(cp):
    counts, reasons, alignment = collections.Counter(), collections.Counter(), collections.Counter()
    rows = []
    for i,cue in enumerate(cp['cues'],1):
        status = cue.get('speakerConfidenceStatus','UNKNOWN')
        reason = cue.get('speakerConfidenceReason') or 'missing_reason'
        counts[status] += 1
        reasons[(status,reason)] += 1
        a = cue.get('alignment') or {}
        alignment[a.get('level','unaligned')] += 1
        if status != 'HIGH_CONFIDENCE':
            rows.append(dict(index=i,start=cue.get('start'),end=cue.get('end'),status=status,reason=reason,
                speaker=cue.get('speakerId'),suggested=cue.get('suggestedSpeakerId'),confidence=cue.get('confidence'),
                alignment=a.get('level'),original_start=a.get('originalStart'),original_end=a.get('originalEnd'),
                regular_coverage=coverage(cue,cp.get('turns',[])) if valid_span(cue) else {},
                exclusive_coverage=coverage(cue,cp.get('exclusiveTurns',[])) if valid_span(cue) else {},
                embedding=cue.get('speakerEmbeddingEvidence'),source=cue.get('sourceText'),translation=cue.get('text')))
    return dict(total=len(cp['cues']),counts=dict(counts),alignment=dict(alignment),reasons=[dict(status=k[0],reason=k[1],count=v) for k,v in reasons.most_common()],review=rows)


def build_windows(turns, duration, max_seconds=18, max_gap=.35):
    """Merge adjacent same-speaker turns only; never bridge another speaker."""
    if max_seconds <= 0 or max_gap < 0:
        raise ValueError('Invalid window configuration')
    windows=[]
    for turn in sorted((t for t in turns if valid_span(t) and speaker(t)),key=lambda t:(t['start'],t['end'])):
        a,b=max(0.,turn['start']),min(duration,turn['end']); who=speaker(turn)
        while b>a:
            stop=min(b,a+max_seconds)
            prev=windows[-1] if windows else None
            if prev and prev['speakerId']==who and 0 <= a-prev['end'] <= max_gap and stop-prev['start'] <= max_seconds:
                prev['end']=stop
            else:
                windows.append(dict(start=a,end=stop,speakerId=who))
            a=stop
    return windows


def speaker_first(cp, model, language, audio_kind='source'):
    audio=Path(cp['sourceAudio'] if audio_kind=='source' else cp['vocalsAudio'])
    if not audio.is_file():
        raise ValueError('Checkpoint audio not available')
    turns=cp.get('exclusiveTurns') or []
    if not turns:
        raise ValueError('Exclusive diarization missing; cannot safely run this experiment')
    duration=float(cp['duration']); windows=build_windows(turns,duration)
    import mlx_whisper
    results=[]; empty=[]; started=time.perf_counter()
    with tempfile.TemporaryDirectory(prefix='speaker-first-') as folder:
        clip=Path(folder)/'clip.wav'
        for i,w in enumerate(windows):
            # A little context for ASR, but only retain words centered in this turn.
            start=max(0,w['start']-.2); end=min(duration,w['end']+.2)
            subprocess.run(['ffmpeg','-nostdin','-v','error','-y','-ss',str(start),'-i',str(audio),'-t',str(end-start),'-ac','1','-ar','16000',str(clip)],check=True)
            opts=dict(path_or_hf_repo=model,task='transcribe',verbose=False,word_timestamps=True,condition_on_previous_text=False)
            if language!='auto': opts['language']=language
            raw=mlx_whisper.transcribe(str(clip),**opts)
            found=0
            for seg in raw.get('segments',[]):
                words=[]
                for x in seg.get('words') or []:
                    if not valid_span(x): continue
                    a,b=start+x['start'],start+x['end']
                    if w['start'] <= (a+b)/2 < w['end'] and str(x.get('word','')).strip():
                        words.append(dict(word=x['word'],start=max(w['start'],a),end=min(w['end'],b)))
                if not words: continue
                a,b=words[0]['start'],words[-1]['end']
                if b<=a: continue
                regular=coverage(dict(start=a,end=b),cp.get('turns',[]))
                competitors=[k for k,v in regular.items() if k!=w['speakerId'] and v>.05]
                text=''.join(x['word'] for x in words).strip()
                if not text: continue
                results.append(dict(start=a,end=b,sourceText=text,speakerId=w['speakerId'],words=words,
                    speakerConfidenceStatus='MEDIUM_CONFIDENCE',speakerConfirmed=False,
                    speakerConfidenceReason='experimental_competing_speaker' if competitors else 'experimental_speaker_first',competingSpeakers=competitors))
                found+=1
            if not found: empty.append(w)
    results.sort(key=lambda r:(r['start'],r['end']))
    # Report original cues with little temporal coverage, do not silently drop them.
    uncovered=[]
    for i,c in enumerate(cp['cues'],1):
        if not valid_span(c): continue
        v=union_length([(max(c['start'],r['start']),min(c['end'],r['end'])) for r in results if min(c['end'],r['end'])>max(c['start'],r['start'])])/(c['end']-c['start'])
        if v<.5: uncovered.append(dict(index=i,start=c['start'],end=c['end'],coverage=round(v,3),source=c.get('sourceText')))
    return dict(experimental=True,requires_review=True,elapsed_seconds=round(time.perf_counter()-started,3),model=model,audio_kind=audio_kind,windows=len(windows),segments=results,empty_windows=empty,original_cues_low_coverage=uncovered,baseline=diagnose(cp)['counts'])


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('mode',choices=['diagnose','speaker-first']);p.add_argument('--job',required=True);p.add_argument('--db',default='.download-state/studio.sqlite');p.add_argument('--out',required=True);p.add_argument('--model',default='mlx-community/whisper-small-mlx');p.add_argument('--language',default='zh');p.add_argument('--audio',choices=['source','vocals'],default='source');p.add_argument('--authorized',action='store_true')
    a=p.parse_args();media,status,cp=read_job(a.db,a.job)
    if a.mode=='speaker-first' and not a.authorized: p.error('Confirm content processing rights with --authorized')
    output=Path(a.out);output.parent.mkdir(parents=True,exist_ok=True)
    if output.exists(): p.error('Output already exists; choose another path')
    data=diagnose(cp) if a.mode=='diagnose' else speaker_first(cp,a.model,a.language,a.audio)
    data.update(job=a.job,media=media,job_status=status)
    with output.open('x',encoding='utf-8') as f: json.dump(data,f,ensure_ascii=False,indent=2)
    print(json.dumps({k:v for k,v in data.items() if k not in ('review','segments','empty_windows','original_cues_low_coverage')},ensure_ascii=False,indent=2))

if __name__=='__main__': main()
