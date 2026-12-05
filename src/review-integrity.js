// Keep model predictions separate from editable production mappings.
const own = (value, key) => Object.hasOwn(value, key);
export const isNoSpeech = cue => cue.groundTruthReviewed === true && cue.groundTruthStatus === 'no_speech';
export function originalPrediction(cue, confidenceStatus) {
  return {
    modelSuggestedSpeakerId: own(cue, 'modelSuggestedSpeakerId') ? cue.modelSuggestedSpeakerId : (cue.suggestedSpeakerId ?? cue.speakerId ?? null),
    modelConfidenceStatus: cue.modelConfidenceStatus ?? cue.speakerConfidenceStatus ?? confidenceStatus(cue),
  };
}
export function evaluationBaseline(cue, index, confidenceStatus) {
  return cue.evaluationBaseline || {
    cueId: cue.cueId || `cue-${index}`, start: cue.start, end: cue.end,
    sourceText: cue.sourceText ?? '', ...originalPrediction(cue, confidenceStatus),
  };
}
export function baselineMatches(cue, baseline) {
  return cue.cueId === baseline.cueId && cue.start === baseline.start && cue.end === baseline.end && (cue.sourceText ?? '') === baseline.sourceText;
}
export function editedMapping(previous, next, confidenceStatus) {
  const changed = previous.speakerId !== next.speakerId || previous.start !== next.start || previous.end !== next.end;
  const confirmed = !!next.speakerId && next.speakerConfirmed === true;
  const oldStatus = confidenceStatus(previous);
  const status = confirmed ? 'MANUALLY_CONFIRMED' : changed || oldStatus === 'MANUALLY_CONFIRMED' ? 'LOW_CONFIDENCE' : oldStatus;
  return { speakerConfirmed: confirmed, speakerConfidenceStatus: status };
}
export function validateTimelineIdentity(previous, submitted) {
  const used = new Map(), ids = new Set();
  for (const [index, cue] of submitted.entries()) {
    const parentIndex = cue.originalIndex ?? index;
    if (!Number.isInteger(parentIndex) || parentIndex < 0 || parentIndex >= previous.length) throw Error('Timeline cue index không hợp lệ.');
    const parentId = previous[parentIndex].cueId || `cue-${parentIndex}`;
    const id = cue.cueId || parentId;
    if (typeof id !== 'string' || (id !== parentId && !id.startsWith(`${parentId}:split-`)) || ids.has(id)) throw Error('Timeline cue ID không hợp lệ hoặc bị trùng.');
    ids.add(id);
    if (!used.has(parentIndex)) used.set(parentIndex, []);
    used.get(parentIndex).push(id);
  }
  if (used.size !== previous.length) throw Error('Timeline thiếu câu gốc; không được bỏ câu thoại khi lưu.');
  for (const [index, children] of used) {
    const parentId = previous[index].cueId || `cue-${index}`;
    if (children.length > 1 && children.includes(parentId)) throw Error('Không thể giữ cả câu gốc và các dòng tách.');
  }
}

const sourceId = (cue, index) => String(cue.sourceCueId || `source-${index + 1}`);
const cueId = (cue, index) => String(cue.cueId || `cue-${index}`);
const textKey = value => String(value || '').normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '');

function identityFields(cue, index) {
  return {
    cueId: cueId(cue, index), sourceCueId: sourceId(cue, index), originalIndex: cue.isDraftNew === true ? null : Number(cue.originalIndex ?? index),
    start: cue.start, end: cue.end, sourceText: cue.sourceText ?? '', text: cue.text ?? '',
    speakerId: cue.speakerId ?? null, speakerConfirmed: cue.speakerConfirmed === true,
    speakerConfidenceStatus: cue.speakerConfidenceStatus || 'LOW_CONFIDENCE',
    qualityIssues: Array.isArray(cue.qualityIssues) ? cue.qualityIssues : [],
    qualityReviewed: cue.qualityReviewed === true, qualityReviewExplicit: cue.qualityReviewExplicit === true,
    groundTruthReviewed: cue.groundTruthReviewed === true, groundTruthStatus: cue.groundTruthStatus || 'pending',
    groundTruthSpeakerId: cue.groundTruthSpeakerId ?? null,
    translationProposal: cue.translationProposal ?? null, translationProposalApplied: cue.translationProposalApplied === true,
    translationSplit: cue.translationSplit === true, draftSplitKind: cue.draftSplitKind || null,
    overlapConfirmed: cue.overlapConfirmed === true, isDraftNew: cue.isDraftNew === true,
    createdFromMissingCue: cue.createdFromMissingCue === true, draftEvidence: cue.draftEvidence ?? null,
    asrEvidence: cue.asrEvidence ?? null,
  };
}

function timelineIssues(previous, submitted, duration, speakerIds, { final = false } = {}) {
  const issues = [], ids = new Set(), groups = new Map(), newSources = new Set(), existingSources = new Set(previous.map(sourceId)), known = new Set(speakerIds || []);
  if (!Array.isArray(previous) || !Array.isArray(submitted) || !submitted.length || submitted.length > 20000) return ['Timeline trống hoặc vượt giới hạn.'];
  const add = (cue, reason) => issues.push({ cueId: cue?.cueId || null, reason });
  let lastStart = -Infinity;
  for (const [index, cue] of submitted.entries()) {
    if (!cue || typeof cue !== 'object') { add(null, 'invalid_cue'); continue; }
    const id = String(cue.cueId || ''), start = Number(cue.start), end = Number(cue.end), sourceCueId = String(cue.sourceCueId || '');
    if (!id || ids.has(id)) add(cue, 'duplicate_or_missing_cue_id'); else ids.add(id);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > duration) add(cue, 'invalid_timestamp');
    if (final && start < lastStart) add(cue, 'timeline_order_changed');
    if (Number.isFinite(start)) lastStart = start;
    if (String(cue.text ?? '').length > 4000 || String(cue.sourceText ?? '').length > 4000) add(cue, 'text_too_long');
    if (cue.speakerId && known.size && !known.has(cue.speakerId)) add(cue, 'unknown_speaker');
    if (cue.groundTruthReviewed === true && (!['speaker','overlap','no_speech','unclear','untracked'].includes(cue.groundTruthStatus) || (cue.groundTruthStatus === 'speaker' && !known.has(cue.groundTruthSpeakerId)))) add(cue, 'invalid_ground_truth');
    if (cue.isDraftNew === true) {
      if (!id.startsWith('cue-added-') || !sourceCueId.startsWith('source-added-') || newSources.has(sourceCueId) || existingSources.has(sourceCueId)) add(cue, 'invalid_new_cue_identity');
      newSources.add(sourceCueId);
      if (cue.draftEvidence?.reviewed !== true || !String(cue.draftEvidence?.sourceTranscript || cue.draftEvidence?.vocalsTranscript || '').trim()) add(cue, 'new_cue_needs_heard_asr_evidence');
      if (final && (!String(cue.sourceText || '').trim() || !String(cue.text || '').trim())) add(cue, 'new_cue_text_required');
      continue;
    }
    const parentIndex = Number(cue.originalIndex);
    if (!Number.isInteger(parentIndex) || parentIndex < 0 || parentIndex >= previous.length) { add(cue, 'invalid_parent_index'); continue; }
    const parent = previous[parentIndex], parentId = cueId(parent, parentIndex), parentSourceId = sourceId(parent, parentIndex);
    if (sourceCueId !== parentSourceId) add(cue, 'source_cue_id_mismatch');
    const expected = cue.cueId === parentId || id.startsWith(`${parentId}:split-`);
    if (!expected) add(cue, 'cue_id_not_stable');
    if (!groups.has(parentIndex)) groups.set(parentIndex, []);
    groups.get(parentIndex).push(cue);
  }
  if (groups.size !== previous.length) issues.push({ cueId: null, reason: 'original_cue_missing' });
  for (const [parentIndex, group] of groups) {
    const parent = previous[parentIndex], start = Number(parent.start), end = Number(parent.end), parentId = cueId(parent, parentIndex);
    if (group.length > 1) {
      const indexes = group.map(cue => Number(cue.cueId.slice(`${parentId}:split-`.length))).sort((a,b)=>a-b);
      if (group.some(cue => !cue.cueId.startsWith(`${parentId}:split-`)) || indexes.some((value,index)=>!Number.isInteger(value)||value!==index)) add(group[0], 'split_ids_not_contiguous');
      const ordered = [...group].sort((a,b)=>Number(a.start)-Number(b.start)||Number(a.end)-Number(b.end));
      if (ordered.some(cue => Number(cue.start) < start - 0.15 || Number(cue.end) > end + 0.15)) add(group[0], 'split_outside_parent');
      const translationSplit = group.some(cue => cue.translationSplit === true);
      if ((translationSplit || final) && textKey(ordered.map(cue=>cue.sourceText).join('')) !== textKey(parent.sourceText)) add(group[0], 'split_source_coverage_mismatch');
      if (final && ordered.some((cue,index)=>index>0 && Number(cue.start) < Number(ordered[index-1].end)-0.02) && !ordered.every(cue=>cue.overlapConfirmed===true)) add(group[0], 'split_overlap_needs_confirmation');
      if (final && ordered.some(cue=>!String(cue.text||'').trim()||!String(cue.sourceText||'').trim())) add(group[0], 'split_text_required');
    } else {
      const only = group[0];
      if (only.cueId !== parentId) add(only, 'split_parent_missing');
      const reviewedNoSpeech=only.groundTruthReviewed===true&&only.groundTruthStatus==='no_speech';
      if (final && (!String(only.text||'').trim() || (!reviewedNoSpeech&&!String(only.sourceText||'').trim()))) add(only, 'cue_text_required');
    }
  }
  if (final) {
    const baselineByIndex = new Map(previous.map((cue,index)=>[index,{start:Number(cue.start),end:Number(cue.end)}]));
    for (let i=0;i<submitted.length;i++) for (let j=i+1;j<submitted.length;j++) {
      const a=submitted[i], b=submitted[j], overlap=Math.min(Number(a.end),Number(b.end))-Math.max(Number(a.start),Number(b.start));
      if (overlap<=0.02) continue;
      const ai=Number(a.originalIndex),bi=Number(b.originalIndex),oldA=baselineByIndex.get(ai),oldB=baselineByIndex.get(bi);
      const existed=ai!==bi&&Number.isInteger(ai)&&Number.isInteger(bi)&&oldA&&oldB&&Math.min(oldA.end,oldB.end)-Math.max(oldA.start,oldB.start)>0.02;
      if (!existed && !(a.overlapConfirmed===true&&b.overlapConfirmed===true)) add(b, 'new_overlap_needs_confirmation');
    }
  }
  return issues;
}

export function validateReviewDraft(previous, submitted, duration, speakerIds = []) {
  const issues = timelineIssues(previous, submitted, duration, speakerIds);
  if (issues.length) throw Error(`Bản nháp không hợp lệ: ${issues[0].reason} (${issues[0].cueId || 'timeline'}).`);
  return submitted.map((cue, index) => identityFields(cue, index));
}

export function reviewDraftIssues(previous, submitted, duration, speakerIds = []) {
  return timelineIssues(previous, submitted, duration, speakerIds, { final: true });
}

export function validateTimelineReview(previous, submitted, duration, speakerIds = []) {
  const issues = reviewDraftIssues(previous, submitted, duration, speakerIds);
  if (issues[0]?.reason === 'invalid_ground_truth') throw Error(`Nhãn ground truth tại ${issues[0].cueId || 'timeline'} chưa hợp lệ.`);
  if (issues.length) throw Error(`Timeline review chưa hợp lệ: ${issues[0].reason} (${issues[0].cueId || 'timeline'}).`);
  return submitted.map((cue, index) => identityFields(cue, index));
}

export function mergeReviewDraft(canonicalCues, draftCues) {
  if (!Array.isArray(draftCues)) return canonicalCues;
  const bySource = new Map(canonicalCues.map((cue,index)=>[sourceId(cue,index),cue]));
  return draftCues.map((draft,index)=>{
    if (draft.isDraftNew===true) return {...draft, evaluationBaseline:null, modelSuggestedSpeakerId:null, modelConfidenceStatus:'LOW_CONFIDENCE'};
    const base=canonicalCues[Number(draft.originalIndex)];
    if (!base || sourceId(base,Number(draft.originalIndex))!==String(draft.sourceCueId)) return null;
    const currentProposal=bySource.get(String(draft.sourceCueId))?.translationProposal;
    return {...base,...draft,evaluationBaseline:base.evaluationBaseline,modelSuggestedSpeakerId:base.modelSuggestedSpeakerId,modelConfidenceStatus:base.modelConfidenceStatus,asrEvidence:base.asrEvidence,hybridEvidence:base.hybridEvidence,translationProposal:currentProposal||draft.translationProposal||base.translationProposal||null};
  }).filter(Boolean);
}
