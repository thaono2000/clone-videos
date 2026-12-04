// Conservative QA: preserve source identity, flag suspicious ASR, never delete speech.
const ms = n => Math.round(Number(n) * 1000);
const norm = s => String(s ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
export function assertPairedSubtitles(source, target) {
  if (source.length !== target.length) throw Error('SRT gốc và SRT dịch khác số câu; cần khôi phục hoặc dịch lại từ bản gốc.');
  for (let i = 0; i < source.length; i++) {
    if (ms(source[i].start) !== ms(target[i].start) || ms(source[i].end) !== ms(target[i].end)) {
      throw Error(`SRT dịch lệch timestamp tại câu ${i + 1}; không ghép theo thứ tự. Khôi phục cặp SRT hoặc dịch lại; không dùng aligned-translated.srt làm bản dịch gốc.`);
    }
  }
  return target;
}
export function inspectSourceCues(cues, language='zh') {
  const issues = cues.map(c => {
    const text = norm(c.text), flags = [];
    if (c.end-c.start < 0.35) flags.push('very_short_source_cue');
    if (language === 'zh' && /\p{Script=Latin}/u.test(text) && !/\p{Script=Han}/u.test(text)) flags.push('unexpected_language_review');
    if (language === 'zh' && /\p{Script=Latin}/u.test(text) && /\p{Script=Han}/u.test(text)) flags.push('mixed_language_review');
    return flags;
  });
  for (let i=0; i<cues.length;) {
    let j=i+1; const text=norm(cues[i].text);
    while (j<cues.length && text && norm(cues[j].text)===text && cues[j].start-cues[j-1].end<=3) j++;
    if (text.length<=8 && j-i>=4) for(let k=i;k<j;k++) issues[k].push('repeated_asr_run');
    i=j;
  }
  return issues;
}
export function inspectTranslation(cues, language='vi') {
  return cues.map(c=>{
    const duration=c.end-c.start;
    const units=String(c.text).trim().split(/\s+/u).filter(x=>/[\p{L}\p{N}]/u.test(x)).length;
    const rate=duration>0?units/duration:Infinity;
    return {units,unitsPerSecond:Number(rate.toFixed(2)),issues:language==='vi'&&rate>5?['dense_translation_review']:[]};
  });
}
// Reject risky timing corrections as a group when they would reorder or introduce overlap.
// A large real correction requires explicit listening, not an automatic substitution.
export function guardAlignedTiming(original, proposed, {maxShift=1.5, duration=Infinity}={}) {
  if(original.length!==proposed.length) throw Error('Alignment changed source cue count.');
  const rejected = new Map();
  const reject=(i,reason)=>{if(!rejected.has(i)) rejected.set(i,reason);};
  for(let i=0;i<original.length;i++) {
    const a=original[i],b=proposed[i];
    if(!Number.isFinite(b.start)||!Number.isFinite(b.end)||b.start<0||b.end<=b.start||b.end>duration) reject(i,'invalid_aligned_timing');
    else if(Math.max(Math.abs(a.start-b.start),Math.abs(a.end-b.end))>maxShift) reject(i,'large_alignment_shift');
  }
  const at=i=>rejected.has(i)?original[i]:proposed[i];
  const changed=i=>ms(original[i].start)!==ms(proposed[i].start)||ms(original[i].end)!==ms(proposed[i].end);
  // Iterate because reverting one cue can create a new conflict with a neighbor.
  let count;
  do {
    count=rejected.size;
    for(let i=1;i<original.length;i++) {
      const a=at(i-1),b=at(i);
      const oldOverlap=Math.max(0,Math.min(original[i-1].end,original[i].end)-Math.max(original[i-1].start,original[i].start));
      const overlap=Math.max(0,Math.min(a.end,b.end)-Math.max(a.start,b.start));
      if(b.start<a.start-0.001 || overlap>oldOverlap+0.05) {
        if(changed(i-1)) reject(i-1,'alignment_order_or_overlap');
        if(changed(i)) reject(i,'alignment_order_or_overlap');
      }
    }
  } while(rejected.size!==count);
  return proposed.map((b,i)=>rejected.has(i)?{...original[i],timingReview:{reason:rejected.get(i),proposedStart:b.start,proposedEnd:b.end}}:b);
}
export function markQualityReview(cue, flags) {
  const issues=[...new Set([...(flags||[]),...(cue.timingReview?[cue.timingReview.reason]:[])])];
  if(!issues.length) return cue;
  return {...cue,qualityIssues:issues,speakerConfirmed:false,speakerConfidenceStatus:'LOW_CONFIDENCE',speakerConfidenceReason:`quality_review:${issues.join(',')}`};
}
