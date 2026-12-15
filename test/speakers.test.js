import test from 'node:test';
import assert from 'node:assert/strict';
import { addHybridSpeakerEvidence, alignCuesToSpeech, alignCuesToWords, applySpeakerEmbeddingEvidence, chooseAlignedSpeakerCue, confidentProfileMatch, cosineSimilarity, mapCuesToSpeakers, rankProfileMatches, rankSeriesProfileCentroids, referenceQuality, referenceTranscriptIssues, segmentCacheKey, speakerConfidenceThresholds, splitCueAtSpeakerChanges, temporalSpeakerCoverage, transcriptSimilarity } from '../src/speakers.js';

test('assigns only a single dominant speaker and marks overlapping speech for review', () => {
  const cues = [{ start: 0, end: 2, text: 'A' }, { start: 2, end: 4, text: 'B' }, { start: 4, end: 6, text: 'C' }];
  const turns = [
    { start: 0, end: 1.9, speaker: 'SPEAKER_00' },
    { start: 2, end: 3, speaker: 'SPEAKER_00' },
    { start: 3, end: 4, speaker: 'SPEAKER_01' },
    { start: 4, end: 6, speaker: 'SPEAKER_01' },
    { start: 5, end: 5.6, speaker: 'SPEAKER_02' },
  ];
  const mapped = mapCuesToSpeakers(cues, turns);
  assert.equal(mapped[0].speakerId, 'SPEAKER_00');
  assert.equal(mapped[1].speakerId, null);
  assert.deepEqual(mapped[1].speakerIds, ['SPEAKER_00', 'SPEAKER_01']);
  assert.equal(mapped[2].speakerId, null);
  assert.equal(mapped[2].overlap, true);
});

test('maps a cue when a single speaker has a clear non-overlapping speech interval', () => {
  const mapped = mapCuesToSpeakers([{ start: 0, end: 2, text: 'A' }], [
    { start: 1, end: 1.7, speaker_id: 'SPEAKER_02' },
  ]);
  assert.equal(mapped[0].speakerId, 'SPEAKER_02');
  assert.equal(mapped[0].confidence, 0.35);
});

test('maps adjacent turns only when one speaker clearly dominates and turns do not overlap', () => {
  const mapped = mapCuesToSpeakers([{ start: 0, end: 2, text: 'A' }], [
    { start: 0.1, end: 1.2, speaker_id: 'SPEAKER_00' },
    { start: 1.25, end: 1.5, speaker_id: 'SPEAKER_01' },
  ]);
  assert.equal(mapped[0].speakerId, 'SPEAKER_00');
  assert.equal(mapped[0].overlap, false);
});

test('maps low-coverage speech when the same speaker is present at both cue edges', () => {
  const mapped = mapCuesToSpeakers([{ start: 1, end: 2, text: 'short cue' }], [
    { start: 0.5, end: 1.04, speaker_id: 'SPEAKER_01' },
    { start: 1.94, end: 2.5, speaker_id: 'SPEAKER_01' },
  ]);
  assert.equal(mapped[0].speakerId, 'SPEAKER_01');
  assert.equal(mapped[0].speakerEvidence.method, 'same-speaker-edge-turns');
  assert.equal(mapped[0].speakerConfidenceStatus, 'MEDIUM_CONFIDENCE');
});

test('fills a short gap only when the same diarized speaker brackets the cue', () => {
  const cues = [{ start: 1.2, end: 1.8, text: 'spoken phrase' }, { start: 4.0, end: 4.5, text: 'ambiguous' }];
  const mapped = mapCuesToSpeakers(cues, [
    { start: 0, end: 1, speaker_id: 'SPEAKER_00' },
    { start: 2, end: 3, speaker_id: 'SPEAKER_00' },
    { start: 3.5, end: 3.9, speaker_id: 'SPEAKER_01' },
    { start: 4.6, end: 5, speaker_id: 'SPEAKER_02' },
  ]);
  assert.equal(mapped[0].speakerId, 'SPEAKER_00');
  assert.equal(mapped[1].speakerId, null);
});

test('uses unique same-speaker bracketing as timeline evidence', () => {
  const mapped = mapCuesToSpeakers([{ start: 1.2, end: 1.8, text: 'spoken phrase' }], [
    { start: 0, end: 1, speaker_id: 'SPEAKER_00' },
    { start: 2, end: 3, speaker_id: 'SPEAKER_00' },
  ]);
  assert.equal(mapped[0].speakerId, 'SPEAKER_00');
  assert.equal(mapped[0].speakerEvidence.method, 'bracketed-turns');
  assert.equal(mapped[0].speakerEvidence.beforeGap, 0.2);
  assert.equal(mapped[0].speakerEvidence.afterGap, 0.2);
});

test('aligns a subtitle offset only to a unique matching local ASR segment', () => {
  const cue = { start: 90, end: 91, text: '我草我倒地了' };
  const aligned = alignCuesToSpeech([cue], [
    { start: 85, end: 86, text: '我炒我倒地了' },
    { start: 89, end: 90, text: '别的句子' },
  ]);
  assert.equal(aligned[0].start, 85);
  assert.equal(aligned[0].alignment.method, process.platform === 'linux' ? 'faster-whisper' : 'mlx-whisper');
  assert.equal(aligned[0].alignment.segmentIndex, 0);
  assert.equal(alignCuesToSpeech([cue], [{ start: 85, end: 86, text: '无关内容' }])[0].start, 90);
  assert.equal(alignCuesToSpeech([cue], [{ start: 100, end: 101, text: '我来帮你' }])[0].start, 90);
});

test('positions individual subtitle phrases inside one longer ASR segment', () => {
  const cues = [
    { start: 47, end: 48, text: '一个小色鬼' },
    { start: 49, end: 50, text: '真是长大了啊' },
  ];
  const aligned = alignCuesToSpeech(cues, [{ start: 48, end: 50.8, text: '一个小色鬼真是长大了啊' }]);
  assert.ok(aligned[0].start < aligned[1].start);
  assert.ok(aligned[0].end <= aligned[1].start + 0.01);
});

test('aligns repeated subtitle text to the nearest word-timestamp occurrence', () => {
  const words = [
    { word: '我', start: 1, end: 1.1 }, { word: '来', start: 1.1, end: 1.2 }, { word: '吃', start: 1.2, end: 1.3 }, { word: '你', start: 1.3, end: 1.4 },
    { word: '我', start: 20, end: 20.1 }, { word: '来', start: 20.1, end: 20.2 }, { word: '吃', start: 20.2, end: 20.3 }, { word: '你', start: 20.3, end: 20.4 },
  ];
  const [aligned] = alignCuesToWords([{ start: 19.8, end: 20.7, sourceText: '我来吃你' }], { words });
  assert.equal(aligned.start, 20);
  assert.equal(aligned.end, 20.4);
  assert.equal(aligned.alignment.level, 'word');
  assert.equal(aligned.alignment.matchedWords.length, 4);
});

test('word alignment will not guess a repeated one-character subtitle', () => {
  const cue = { start: 5, end: 5.5, sourceText: '再' };
  assert.equal(alignCuesToWords([cue], { words: [{ word: '再', start: 5, end: 5.2 }] })[0].alignment, undefined);
});

test('exclusive word speaker changes split a cue without dropping source or translated text', () => {
  const cue = { start: 0, end: 2, sourceText: '你好世界再见', text: 'Xin chào thế giới nhé', alignment: { level: 'word', matchedWords: [
    { word: '你好', start: 0, end: 0.4 }, { word: '朋友', start: 0.4, end: 0.8 },
    { word: '再见', start: 1, end: 1.4 }, { word: '明天', start: 1.4, end: 1.8 },
  ] } };
  const turns = [{ speaker_id: 'SPEAKER_00', start: 0, end: 0.8 }, { speaker_id: 'SPEAKER_01', start: 1, end: 1.8 }];
  const split = splitCueAtSpeakerChanges(cue, turns, turns);
  assert.equal(split.length, 2);
  assert.deepEqual(split.map(item => item.speakerId), ['SPEAKER_00', 'SPEAKER_01']);
  assert.equal(split.map(item => item.sourceText).join(''), cue.sourceText);
  assert.equal(split.map(item => item.text).join(' '), cue.text);
  assert.ok(split.every(item => item.speakerConfidenceStatus === 'MEDIUM_CONFIDENCE' && item.translationSplit));
});

test('speaker mapping exposes configurable confidence bands and does not hide overlap', () => {
  const thresholds = speakerConfidenceThresholds({ STUDIO_SPEAKER_HIGH_THRESHOLD: '0.9', STUDIO_SPEAKER_MEDIUM_THRESHOLD: '0.4' });
  const [medium, low] = mapCuesToSpeakers([
    { start: 0, end: 2, text: 'medium' }, { start: 2, end: 4, text: 'overlap' },
  ], [
    { start: 0, end: 1, speaker_id: 'SPEAKER_00' },
    { start: 2, end: 4, speaker_id: 'SPEAKER_00' },
    { start: 3, end: 4, speaker_id: 'SPEAKER_01' },
  ], { thresholds });
  assert.equal(medium.speakerConfidenceStatus, 'MEDIUM_CONFIDENCE');
  assert.equal(low.speakerConfidenceStatus, 'LOW_CONFIDENCE');
  assert.equal(low.speakerId, null);
});

test('embedding can suggest a speaker, but conflicting signals require review', () => {
  const suggested = applySpeakerEmbeddingEvidence({ speakerId: null, overlap: false, confidence: 0, speakerConfidenceStatus: 'LOW_CONFIDENCE' }, [
    { profileId: 'SPEAKER_02', score: 0.82 }, { profileId: 'SPEAKER_01', score: 0.5 },
  ]);
  assert.equal(suggested.speakerId, 'SPEAKER_02');
  assert.equal(suggested.speakerConfidenceStatus, 'MEDIUM_CONFIDENCE');
  const conflict = applySpeakerEmbeddingEvidence({ speakerId: 'SPEAKER_00', overlap: false, confidence: 0.6, speakerConfidenceStatus: 'MEDIUM_CONFIDENCE' }, [
    { profileId: 'SPEAKER_02', score: 0.82 }, { profileId: 'SPEAKER_00', score: 0.5 },
  ]);
  assert.equal(conflict.speakerId, null);
  assert.equal(conflict.speakerConfidenceReason, 'temporal_embedding_conflict');
});

test('speaker identity matching ranks embeddings without assuming local IDs are global IDs', () => {
  assert.equal(cosineSimilarity([1, 0], [0.8, 0.6]), 0.8);
  assert.equal(cosineSimilarity([1], [1, 2]), null);
  assert.deepEqual(rankProfileMatches([1, 0], [
    { id: 'p2', embedding: '[0,1]' },
    { id: 'p1', label: 'Main', embedding: [0.9, 0.1] },
  ]).map(x => x.profileId), ['p1', 'p2']);
});

test('automatic profile matching needs both a strong score and a clear margin', () => {
  assert.equal(confidentProfileMatch([{ profileId: 'same', score: 0.92 }, { profileId: 'other', score: 0.15 }]).profileId, 'same');
  assert.equal(confidentProfileMatch([{ profileId: 'same', score: 0.79 }, { profileId: 'other', score: 0.2 }]), null);
  assert.equal(confidentProfileMatch([{ profileId: 'same', score: 0.9 }, { profileId: 'other', score: 0.84 }]), null);
});

test('sample quality highlights unsafe clips and segment cache keys are stable', () => {
  const good = referenceQuality({ duration: 10, speechSeconds: 9, rms: 0.03 });
  const bad = referenceQuality({ duration: 3, speechSeconds: 2, rms: 0, clippedFraction: 0.02, overlapSeconds: 1 });
  assert.ok(good.score > bad.score);
  assert.ok(bad.issues.includes('duration'));
  assert.ok(bad.issues.includes('overlap'));
  assert.equal(segmentCacheKey({ profileId: 'p1', text: 'Xin chào' }), segmentCacheKey({ profileId: 'p1', text: 'Xin chào' }));
  assert.notEqual(segmentCacheKey({ profileId: 'p1', text: 'Xin chào' }), segmentCacheKey({ profileId: 'p2', text: 'Xin chào' }));
});

test('short ASR references are surfaced for manual review before profile approval', () => {
  assert.deepEqual(referenceTranscriptIssues('小美'), ['transcript_too_short']);
  assert.deepEqual(referenceTranscriptIssues('这是一个足够长的中文参考语音'), []);
  assert.deepEqual(referenceTranscriptIssues('A short sample sentence with enough words.'), []);
  assert.deepEqual(referenceTranscriptIssues(''), ['transcript_too_short']);
});


test('duplicate same-speaker turns cannot inflate temporal coverage', () => {
  const [cue] = mapCuesToSpeakers([{ start: 0, end: 2 }], [
    { start: 0, end: 1, speaker: 'A' }, { start: 0, end: 1, speaker: 'A' },
    { start: 0.5, end: 1, speaker: 'A' },
  ]);
  assert.equal(cue.confidence, 0.5);
  assert.equal(cue.speakerConfidenceStatus, 'MEDIUM_CONFIDENCE');
});

test('exclusive diarization does not erase a competing regular speaker', () => {
  const turns = [{ start: 0, end: 1, speaker: 'A' }, { start: 1, end: 2, speaker: 'B' }];
  const [cue] = mapCuesToSpeakers([{ start: 0, end: 2 }], turns, { exclusiveTurns: [turns[0]] });
  assert.equal(cue.speakerId, null);
  assert.equal(cue.speakerConfidenceStatus, 'LOW_CONFIDENCE');
});

test('word alignment accepts structured ASR data with missing word timestamps', () => {
  const [cue] = alignCuesToWords([{ start: 4, end: 5, text: '你好朋友' }], {
    segments: [{ start: 3, end: 4, text: '你好朋友' }], words: [],
  });
  assert.equal(cue.start, 3);
  assert.equal(cue.alignment.method, process.platform === 'linux' ? 'faster-whisper' : 'mlx-whisper');
});

test('same speaker alignment retains corrected timestamps and conflicting evidence requires review', () => {
  const original = { start: 4, end: 6, speakerId: 'A', speakerIds: ['A'], speakerConfidenceStatus: 'HIGH_CONFIDENCE' };
  const aligned = { start: 3, end: 5, speakerId: 'A', speakerIds: ['A'], speakerConfidenceStatus: 'HIGH_CONFIDENCE', alignment: { level: 'word' } };
  assert.equal(chooseAlignedSpeakerCue(original, aligned).start, 3);
  const conflict = chooseAlignedSpeakerCue(original, { ...aligned, speakerId: 'B', speakerIds: ['B'] });
  assert.equal(conflict.speakerId, null);
  assert.equal(conflict.speakerConfidenceStatus, 'LOW_CONFIDENCE');
  assert.deepEqual(conflict.speakerIds, ['A', 'B']);
  const neighbor = { ...aligned, alignment: { level: 'neighbor-offset' } };
  assert.equal(chooseAlignedSpeakerCue(original, neighbor), original);
  const overlap = { ...aligned, speakerId: null, overlap: true, speakerConfidenceStatus: 'LOW_CONFIDENCE' };
  assert.equal(chooseAlignedSpeakerCue(original, overlap).speakerConfidenceStatus, 'LOW_CONFIDENCE');
});

test('empty confidence environment variables retain safe defaults', () => {
  assert.deepEqual(speakerConfidenceThresholds({ STUDIO_SPEAKER_HIGH_THRESHOLD: '', STUDIO_SPEAKER_MEDIUM_THRESHOLD: ' ' }), speakerConfidenceThresholds({}));
});

test('hybrid evidence uses source and vocals VAD, transcript, and both embeddings without auto-confirming', () => {
  assert.equal(transcriptSimilarity('你好，世界！', '你好世界'), 1);
  const cue = { sourceText: '这是一个完整的测试句子', speakerId: null, overlap: false, speakerConfidenceStatus: 'LOW_CONFIDENCE' };
  const matches = [{ profileId: 'SPEAKER_00', score: 0.81 }, { profileId: 'SPEAKER_01', score: 0.55 }];
  const result = addHybridSpeakerEvidence(cue, {
    sourceTranscript: '这是一个完整的测试句子', vocalsTranscript: '这是一个完整的测试句子',
    sourceMatches: matches, vocalsMatches: matches,
    vadCoverage: { source: { speechCoverage: 0.72 }, vocals: { speechCoverage: 0.68 } },
  });
  assert.equal(result.suggestedSpeakerId, 'SPEAKER_00');
  assert.equal(result.speakerConfidenceStatus, 'LOW_CONFIDENCE');
  assert.equal(result.hybridEvidence.decision, 'corroborated_suggestion');
  assert.equal(result.hybridEvidence.autoConfirmed, false);
});

test('hybrid evidence leaves missing VAD or conflicting embeddings in review', () => {
  const cue = { sourceText: '这是一个完整的测试句子', speakerId: 'SPEAKER_00', overlap: false, speakerConfidenceStatus: 'MEDIUM_CONFIDENCE' };
  const same = [{ profileId: 'SPEAKER_00', score: 0.82 }, { profileId: 'SPEAKER_01', score: 0.52 }];
  const noVad = addHybridSpeakerEvidence(cue, {
    sourceTranscript: cue.sourceText, vocalsTranscript: cue.sourceText,
    sourceMatches: same, vocalsMatches: same, vadCoverage: { vocals: { speechCoverage: 0.02 } },
  });
  assert.equal(noVad.speakerConfidenceStatus, 'MEDIUM_CONFIDENCE');
  assert.equal(noVad.hybridEvidence.vadSupportsSpeech, false);
  assert.equal(noVad.hybridEvidence.decision, 'insufficient');
  const conflict = addHybridSpeakerEvidence(cue, {
    sourceTranscript: cue.sourceText, vocalsTranscript: cue.sourceText,
    sourceMatches: same,
    vocalsMatches: [{ profileId: 'SPEAKER_01', score: 0.84 }, { profileId: 'SPEAKER_00', score: 0.5 }],
    vadCoverage: { vocals: { speechCoverage: 0.8 } },
  });
  assert.equal(conflict.speakerId, null);
  assert.equal(conflict.speakerConfidenceStatus, 'LOW_CONFIDENCE');
  assert.equal(conflict.speakerConfidenceReason, 'hybrid_evidence_conflict');
});

test('VAD overlap coverage merges duplicate turns for one speaker', () => {
  assert.deepEqual(temporalSpeakerCoverage({ start: 0, end: 2 }, [
    { start: 0, end: 1, speaker_id: 'A' }, { start: 0.5, end: 1.5, speaker_id: 'A' },
  ]), { A: 0.75 });
});

test('series centroid needs multiple quality approved profiles and returns only a review suggestion', () => {
  const suggestions = rankSeriesProfileCentroids([1, 0], [
    { id: 'p1', character_name: '阿梅', quality: 92, embedding: [1, 0] },
    { id: 'p2', character_name: '阿梅', quality: 87, embedding: [0.9, 0.1] },
    { id: 'p3', character_name: '阿梅', quality: 30, embedding: [1, 0] },
    { id: 'p4', character_name: '', quality: 96, embedding: [1, 0] },
  ]);
  assert.equal(suggestions.length, 1);
  assert.equal(suggestions[0].sampleCount, 2);
  assert.equal(suggestions[0].characterName, '阿梅');
  assert.equal(suggestions[0].profileId, 'p1');
});
