import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeReviewDraft, reviewDraftIssues, validateReviewDraft, validateTimelineReview } from '../src/review-integrity.js';

const base = [
  { cueId: 'cue-0', sourceCueId: 'source-1', start: 0, end: 1, sourceText: '你好', text: 'Xin chào', speakerId: 'SPEAKER_00', evaluationBaseline: { cueId: 'cue-0', start: 0, end: 1, sourceText: '你好', modelSuggestedSpeakerId: 'SPEAKER_00' } },
  { cueId: 'cue-1', sourceCueId: 'source-2', start: 2, end: 3, sourceText: '再见', text: 'Tạm biệt', speakerId: 'SPEAKER_00', evaluationBaseline: { cueId: 'cue-1', start: 2, end: 3, sourceText: '再见', modelSuggestedSpeakerId: 'SPEAKER_00' } },
];
const draft = () => base.map((cue, originalIndex) => ({ ...cue, originalIndex, speakerConfirmed: false, groundTruthReviewed: false, groundTruthStatus: 'pending' }));

test('review draft is keyed by stable cue ID and preserves the immutable ground truth baseline', () => {
  const cues = draft(); cues[1].text = 'Tạm biệt nhé';
  const normalized = validateReviewDraft(base, cues, 4, ['SPEAKER_00']);
  const merged = mergeReviewDraft(base, normalized);
  assert.equal(merged[1].text, 'Tạm biệt nhé');
  assert.deepEqual(merged[1].evaluationBaseline, base[1].evaluationBaseline);
  assert.deepEqual(merged.map(cue => cue.cueId), ['cue-0', 'cue-1']);
});

test('timeline finalization rejects newly introduced overlap unless both cues explicitly confirm it', () => {
  const cues = draft(); cues[0].end = 2.4; cues[1].start = 2.2;
  assert.ok(reviewDraftIssues(base, cues, 4, ['SPEAKER_00']).some(issue => issue.reason === 'new_overlap_needs_confirmation'));
  cues[0].overlapConfirmed = true; cues[1].overlapConfirmed = true;
  assert.equal(validateTimelineReview(base, cues, 4, ['SPEAKER_00']).length, 2);
});

test('translation split validates source coverage, retains sibling drafts, and rejects missing parent cues', () => {
  const cues = draft(); cues[0] = { ...cues[0], cueId: 'cue-0:split-0', start: 0, end: 0.45, sourceText: '你', text: 'Cậu', translationSplit: true };
  cues.splice(1, 0, { ...draft()[0], cueId: 'cue-0:split-1', start: 0.45, end: 1, sourceText: '好', text: 'ơi', translationSplit: true });
  const withSecond = cues.at(-1); withSecond.text = 'Tạm biệt đã sửa';
  assert.equal(validateReviewDraft(base, cues, 4, ['SPEAKER_00']).length, 3);
  assert.throws(() => validateReviewDraft(base, cues.slice(0, 2), 4, ['SPEAKER_00']), /original_cue_missing/);
});

test('new missed-speech cue requires stable new IDs and user-reviewed ASR evidence', () => {
  const cues = draft(); cues.push({ cueId: 'cue-added-abc', sourceCueId: 'source-added-abc', originalIndex: null, isDraftNew: true, start: 3.1, end: 3.8, sourceText: '真的嗎', text: 'Thật sao?', speakerId: null, draftEvidence: { reviewed: true, sourceTranscript: '真的嗎', vocalsTranscript: '' } });
  assert.equal(validateReviewDraft(base, cues, 4, ['SPEAKER_00']).length, 3);
  cues[2].draftEvidence.reviewed = false;
  assert.throws(() => validateReviewDraft(base, cues, 4, ['SPEAKER_00']), /new_cue_needs_heard_asr_evidence/);
});
