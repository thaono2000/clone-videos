import { readFileSync } from 'node:fs';
export const isNoSpeech = c => c.groundTruthReviewed === true && c.groundTruthStatus === 'no_speech';
const norm = s => String(s ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
const valid = c => Number.isFinite(c.start) && Number.isFinite(c.end) && c.start >= 0 && c.end > c.start;
const sourceIdFor = (cue, index) => String(cue.sourceCueId || `source-${index + 1}`);
export const spokenUnits = s => String(s ?? '').trim().split(/\s+/u).filter(x=>/[\p{L}\p{N}]/u.test(x)).length;
// Intersections are unioned so overlapping new cues do not inflate coverage.
export function intervalCoverage(cue, others) {
  if (!valid(cue)) throw Error('Invalid source interval');
  const spans = others.filter(valid).map(x=>[Math.max(cue.start,x.start),Math.min(cue.end,x.end)]).filter(([a,b])=>b>a).sort((a,b)=>a[0]-b[0]);
  let total=0,end=cue.start;
  for(const [a,b] of spans){total+=Math.max(0,b-Math.max(a,end));end=Math.max(end,b);}
  return Math.min(1,total/(cue.end-cue.start));
}
export function compareCueVersions(before, after) {
  const rows = before.map((c,i)=>{
    const hits=after.map((x,j)=>({x,j,overlap:Math.max(0,Math.min(c.end,x.end)-Math.max(c.start,x.start))})).filter(x=>x.overlap>0);
    const coverage=intervalCoverage(c,hits.map(h=>h.x));
    const text=norm(c.text), joined=norm(hits.map(h=>h.x.text).join(''));
    return {oldId:i+1,start:c.start,end:c.end,text:c.text,newIds:hits.map(h=>h.j+1),coverage:Number(coverage.toFixed(4)),textContained:Boolean(text&&joined.includes(text)),status:coverage<0.5?'low_coverage_review':text&&joined.includes(text)?'text_and_time_candidate':'changed_text_review'};
  });
  return {oldCount:before.length,newCount:after.length,netCountChange:after.length-before.length,lowCoverage:rows.filter(r=>r.status==='low_coverage_review').length,rows,interpretation:'Temporal/text comparison only. Neither missing coverage nor repeated ASR proves no speech.'};
}
// Validate a review translation by stable source cue identity. Candidate times
// are retained for review; they never overwrite the source timeline here.
export function validateTranslationReviewImport(sourceCues, input, duration, toleranceSeconds = 0.15) {
  if (!Array.isArray(sourceCues) || !Array.isArray(input) || input.length !== sourceCues.length || input.length > 20000) {
    throw Error('Bản review phải có đúng một nhóm cho mỗi sourceCueId; có thể đã thiếu, gộp hoặc tách cue.');
  }
  const sources = new Map(sourceCues.map((cue, index) => [sourceIdFor(cue, index), cue]));
  if (sources.size !== sourceCues.length) throw Error('sourceCueId trong checkpoint bị trùng.');
  const seen = new Set();
  const cleanText = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 4000;
  return input.map(group => {
    if (!group || typeof group.sourceCueId !== 'string' || !sources.has(group.sourceCueId) || seen.has(group.sourceCueId)) {
      throw Error('Bản review có sourceCueId không hợp lệ hoặc bị trùng.');
    }
    seen.add(group.sourceCueId);
    const parent = sources.get(group.sourceCueId);
    const segments = Array.isArray(group.segments) ? group.segments : [group];
    if (!segments.length || segments.length > 20) throw Error(`Số đoạn tách không hợp lệ tại ${group.sourceCueId}.`);
    const split = segments.length > 1;
    let previousEnd = -Infinity;
    const normalized = segments.map((segment, index) => {
      const start = Number(segment.start), end = Number(segment.end), sourceText = String(segment.sourceText ?? '');
      const text = String(segment.text ?? '').trim();
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > duration || !cleanText(text) || sourceText.length > 4000) {
        throw Error(`Timestamp hoặc nội dung không hợp lệ tại ${group.sourceCueId}, đoạn ${index + 1}.`);
      }
      if (start < previousEnd - 0.02) throw Error(`Các đoạn tách chồng lấn hoặc sai thứ tự tại ${group.sourceCueId}.`);
      previousEnd = end;
      return { start, end, sourceText, text };
    });
    const sourceCoverageMatches = !split || normalized.every(x => x.sourceText.trim()) &&
      norm(normalized.map(x => x.sourceText).join('')) === norm(parent.sourceText ?? '');
    const withinParent = normalized.every(x => x.start >= Number(parent.start) - toleranceSeconds && x.end <= Number(parent.end) + toleranceSeconds);
    const timestampMatches = !split && Math.abs(normalized[0].start - Number(parent.start)) <= toleranceSeconds &&
      Math.abs(normalized[0].end - Number(parent.end)) <= toleranceSeconds;
    const reasons = [];
    if (split && !sourceCoverageMatches) reasons.push('split_source_coverage_mismatch');
    if (split && !withinParent) reasons.push('split_timestamp_outside_source');
    if (!split && !timestampMatches) reasons.push('timestamp_mismatch_review');
    return {
      sourceCueId: group.sourceCueId,
      segments: normalized,
      split,
      sourceCoverageMatches,
      withinParent,
      timestampMatches,
      applicable: !split || (sourceCoverageMatches && withinParent),
      reasons,
    };
  });
}
// A speaker confirmation cannot acknowledge unrelated transcript/translation/timing defects.
export function qualityPending(c){return !isNoSpeech(c)&&Array.isArray(c.qualityIssues)&&c.qualityIssues.length>0&&c.qualityReviewed!==true;}
export function qualityReviewUpdate(previous, edit){
  const changed=['start','end','text','sourceText','speakerId'].some(k=>String(previous[k]??'')!==String(edit[k]??''));
  // Explicit review may accompany a changed row; an old acknowledgement cannot silently carry across edits.
  const acknowledged=edit.qualityReviewed===true&&(!changed||edit.qualityReviewExplicit===true);
  return {qualityReviewed:acknowledged,qualityReviewedAt:acknowledged?(!changed&&previous.qualityReviewedAt?previous.qualityReviewedAt:new Date().toISOString()):null};
}
export function pendingQuality(cues){return cues.filter(qualityPending);}
// User-authored series dictionary, never inferred identity/relationship.
export function loadCharacterDictionary(path=process.env.STUDIO_CHARACTER_DICTIONARY){
  if(!path)return null;
  const raw=readFileSync(path,'utf8');if(raw.length>64000)throw Error('Character dictionary too large');
  const d=JSON.parse(raw);if(d.schema!==1||!Array.isArray(d.terms)||!Array.isArray(d.relationships)||d.terms.length>200||d.relationships.length>200)throw Error('Invalid character dictionary');
  const str=(x)=>typeof x==='string'&&x.trim()&&x.length<=200;
  for(const t of d.terms)if(!str(t.source)||!str(t.target))throw Error('Invalid dictionary term');
  for(const r of d.relationships)if(!str(r.speaker)||!str(r.listener)||!str(r.self)||!str(r.address))throw Error('Invalid dictionary relationship');
  return {terms:d.terms.map(({source,target})=>({source,target})),relationships:d.relationships.map(({speaker,listener,self,address})=>({speaker,listener,self,address}))};
}
export function buildQualityReport(cues){
  return {total:cues.length,pendingQuality:pendingQuality(cues).length,unmapped:cues.filter(c=>!isNoSpeech(c)&&!c.speakerId).length,rows:cues.map((c,i)=>({index:i,cueId:c.cueId??`cue-${i}`,sourceCueId:c.sourceCueId??null,start:c.start,end:c.end,sourceText:c.sourceText??'',text:c.text,speakerId:c.speakerId??null,suggestedSpeakerId:c.suggestedSpeakerId??null,confidence:c.speakerConfidenceStatus??null,qualityIssues:c.qualityIssues??[],timingReview:c.timingReview??null,qualityReviewed:c.qualityReviewed===true,spokenUnits:spokenUnits(c.text),rate:Number((spokenUnits(c.text)/(c.end-c.start)).toFixed(2))}))};
}

// External ASD adapter: anonymous face tracks, linked to episode-local speaker IDs
// only through user-confirmed calibration. This is not an ASD model or identity recognizer.
export function applyVisualEvidence(cues, evidence, knownSpeakers){
  if(evidence?.schema!==1||!Array.isArray(evidence.windows)||!Array.isArray(evidence.trackMappings))throw Error('Invalid ASD evidence schema');
  const known=new Set(knownSpeakers),mapping=new Map();
  for(const m of evidence.trackMappings){if(m.confirmed!==true||typeof m.trackId!=='string'||!known.has(m.speakerId))continue;if(mapping.has(m.trackId)&&mapping.get(m.trackId)!==m.speakerId)throw Error('Conflicting ASD track mapping');mapping.set(m.trackId,m.speakerId);}
  const allWindows=evidence.windows.filter(w=>valid(w)&&typeof w.trackId==='string'&&Number.isFinite(w.score)&&w.score>=0&&w.score<=1);
  const windows=allWindows.filter(w=>mapping.has(w.trackId));
  return cues.map(c=>{
    const visualTrackCandidates=[...new Set(allWindows.map(w=>w.trackId))].map(trackId=>({trackId,coverage:intervalCoverage(c,allWindows.filter(w=>w.trackId===trackId&&w.score>=0.8))})).filter(x=>x.coverage>0).sort((a,b)=>b.coverage-a.coverage).slice(0,3).map(x=>({...x,coverage:Number(x.coverage.toFixed(3)),identityConfirmed:false}));
    const withVisualCandidates=visualTrackCandidates.length?{...c,visualTrackCandidates}:c;
    if(c.speakerConfidenceStatus==='HIGH_CONFIDENCE'||c.speakerConfirmed===true||isNoSpeech(c))return withVisualCandidates;
    const candidates=[...known].map(speakerId=>({speakerId,coverage:intervalCoverage(c,windows.filter(w=>mapping.get(w.trackId)===speakerId&&w.score>=0.8))})).sort((a,b)=>b.coverage-a.coverage);
    const best=candidates[0],next=candidates[1];if(!best||best.coverage<0.6||best.coverage-(next?.coverage??0)<0.25)return withVisualCandidates;
    const existing=c.speakerId||c.suggestedSpeakerId;const conflict=Boolean(existing&&existing!==best.speakerId);
    return {...withVisualCandidates,visualEvidence:{method:'external-asd-calibrated-track',speakerId:best.speakerId,coverage:Number(best.coverage.toFixed(3)),conflict,autoConfirmed:false},...(!existing&&!c.overlap?{suggestedSpeakerId:best.speakerId}:{})};
  });
}
