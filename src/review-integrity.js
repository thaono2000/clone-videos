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
