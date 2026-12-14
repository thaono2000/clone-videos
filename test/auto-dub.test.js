import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createStudio } from '../src/studio-service.js';
import { cuesForVoiceGeneration, referenceCandidateTranscript, scoreReferenceTranscript } from '../src/auto-dub.js';

const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(studio, id, statuses) {
  for (let i = 0; i < 300; i++) {
    const job = studio.snapshot().jobs.find(item => item.id === id);
    if (statuses.includes(job?.status)) return job;
    await tick(20);
  }
  throw Error(`Timed out waiting for ${statuses.join(', ')}`);
}
function video(root, name = 'episode-01.mp4') {
  const path = join(root, name);
  const result = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', '2', '-c:v', 'libx264', '-c:a', 'aac', '-pix_fmt', 'yuv420p', path]);
  assert.equal(result.status, 0, result.stderr?.toString());
  return path;
}

test('reference transcript score catches language and audio-duration mismatch', () => {
  const good = scoreReferenceTranscript({ speech_seconds: 8 }, { language: 'zh', speech_seconds: 7.8, transcript: '这是一个与实际音频长度相符的参考语音' }, 'zh');
  const hallucinated = scoreReferenceTranscript({ speech_seconds: 5.4 }, { language: 'zh', speech_seconds: 9.1, transcript: '啊'.repeat(100) }, 'zh');
  const wrongLanguage = scoreReferenceTranscript({ speech_seconds: 8 }, { language: 'en', speech_seconds: 4, transcript: 'This is a long enough voice sample transcript.' }, 'zh');
  assert.ok(good.score >= 90, JSON.stringify(good));
  assert.deepEqual(good.issues, []);
  assert.ok(hallucinated.score < 50, JSON.stringify(hallucinated));
  assert.ok(hallucinated.issues.includes('transcript_duration_mismatch'));
  assert.ok(hallucinated.issues.includes('transcript_rate_mismatch'));
  assert.ok(wrongLanguage.issues.includes('transcript_language_mismatch'));
});

test('reference transcript lookup keeps repeated candidate IDs scoped to each speaker', () => {
  const transcripts = new Map([
    ['SPEAKER_00:c00', { transcript: 'speaker zero' }],
    ['SPEAKER_02:c00', { transcript: 'speaker two' }],
  ]);
  assert.equal(referenceCandidateTranscript(transcripts, 'SPEAKER_00', { candidate_id: 'c00' }).transcript, 'speaker zero');
  assert.equal(referenceCandidateTranscript(transcripts, 'SPEAKER_02', { candidate_id: 'c00' }).transcript, 'speaker two');
});

test('only human-reviewed no-speech cues are omitted from voice generation', () => {
  const cues = [
    { text: 'Xin chào' },
    { text: 'Maybe speech', groundTruthReviewed: false, groundTruthStatus: 'no_speech' },
    { text: 'Sound effect', groundTruthReviewed: true, groundTruthStatus: 'no_speech' },
  ];
  assert.deepEqual(cuesForVoiceGeneration(cues).map(cue => cue.text), ['Xin chào', 'Maybe speech']);
});

test('SQLite migration adds dubbing checkpoints, speaker profiles and engine verification', async () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-migration-'));
  const studio = createStudio(root);
  await studio.close();
  const db = new DatabaseSync(join(root, '.download-state/studio.sqlite'));
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3);
    for (const table of ['voice_profiles', 'studio_speaker_assignments', 'studio_engine_checks', 'studio_controls']) {
      assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table));
    }
    const columns = db.prepare('PRAGMA table_info(studio_jobs)').all().map(row => row.name);
    assert.ok(columns.includes('stage'));
    assert.ok(columns.includes('checkpoint'));
    assert.ok(columns.includes('batch_id'));
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test('series batch queue pauses between jobs and reports per-episode review progress', { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-batch-'));
  video(root); video(root, 'episode-02.mp4');
  const studio = createStudio(root, {
    speakerReady: () => true, voiceReady: () => true,
    prepareAutomaticDub: async (_file, _original, _translated, _opts, { workDir }) => ({
      workDir, duration: 2, sourceAudio: '', vocalsAudio: '', backgroundAudio: '', verifiedEngines: [],
      speakers: [{ speaker_id: 'SPEAKER_00', turn_count: 1, candidates: [], embedding: null }],
      cues: [{ start: 0, end: 2, speakerId: 'SPEAKER_00', speakerConfidenceStatus: 'HIGH_CONFIDENCE', speakerConfirmed: true, text: 'Xin chào' }],
    }),
  });
  const batchId = '123e4567-e89b-12d3-a456-426614174000';
  try {
    studio.setQueuePaused(true);
    studio.enqueue({ authorized: true, media: 'episode-01.mp4', kind: 'dub-auto', batchId });
    studio.enqueue({ authorized: true, media: 'episode-02.mp4', kind: 'dub-auto', batchId });
    await tick(60);
    let snapshot = studio.snapshot();
    assert.equal(snapshot.queuePaused, true);
    assert.equal(snapshot.batches.find(batch => batch.id === batchId).queued, 2);
    assert.equal(snapshot.jobs.filter(job => job.batchId === batchId && job.status === 'queued').length, 2);
    studio.setQueuePaused(false);
    const ids = snapshot.jobs.filter(job => job.batchId === batchId).map(job => job.id);
    await Promise.all(ids.map(id => waitFor(studio, id, ['needs_review'])));
    snapshot = studio.snapshot();
    const batch = snapshot.batches.find(item => item.id === batchId);
    assert.equal(snapshot.queuePaused, false);
    assert.equal(batch.total, 2);
    assert.equal(batch.needsReview, 2);
    assert.equal(batch.failed, 0);
  } finally { await studio.close(); rmSync(root, { recursive: true, force: true }); }
});

test('confirmed no-speech cues do not need speaker or voice profiles to continue', { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-no-speech-'));
  const input = video(root);
  const studio = createStudio(root, {
    speakerReady: () => true, voiceReady: () => true,
    prepareAutomaticDub: async (_file, _original, _translated, _opts, { workDir }) => {
      mkdirSync(workDir, { recursive: true });
      return {
        workDir, duration: 2, sourceAudio: '', vocalsAudio: '', backgroundAudio: '', verifiedEngines: [],
        speakers: [{ speaker_id: 'SPEAKER_00', turn_count: 0, candidates: [] }],
        cues: [{ start: 0, end: 1, speakerId: null, confidence: 0.1, speakerConfidenceStatus: 'LOW_CONFIDENCE', sourceText: '', text: '[Nhạc nền] / no speech' }],
      };
    },
    generateAutomaticDub: async (_file, output, checkpoint, assignments) => {
      assert.equal(checkpoint.cues[0].groundTruthStatus, 'no_speech');
      assert.deepEqual(assignments, {});
      writeFileSync(output, 'dub-with-silent-voice');
    },
  });
  try {
    const { id } = studio.enqueue({ authorized: true, media: 'episode-01.mp4', kind: 'dub-auto' });
    await waitFor(studio, id, ['needs_review']);
    const review = studio.getSpeakerReview(id);
    await studio.saveTimeline({ authorized: true, jobId: id, cues: review.cues.map(cue => ({ ...cue, groundTruthReviewed: true, groundTruthStatus: 'no_speech' })) });
    studio.continueDub({ authorized: true, voiceAuthorized: true, jobId: id });
    assert.equal((await waitFor(studio, id, ['done'])).status, 'done');
    assert.equal(readFileSync(input + '.studio-dub.mp4', 'utf8'), 'dub-with-silent-voice');
  } finally { await studio.close(); rmSync(root, { recursive: true, force: true }); }
});

test('automatic multi-speaker review, preview, generation, single-cue regeneration and consent revocation', { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-auto-dub-'));
  const input = video(root), originalBytes = readFileSync(input);
  const translatedSrt = input + '.translated.srt';
  const translatedBefore = '1\n00:00:00,000 --> 00:00:01,800\nBản dịch đã lưu trước đó\n';
  writeFileSync(translatedSrt, translatedBefore);
  let generated = 0;
  let generatedModelSettings = null;
  let batchPreviewCalls = 0;
  let activeBatchPreviews = 0, peakBatchPreviews = 0;
  const studio = createStudio(root, {
    speakerReady: () => true,
    voiceReady: () => true,
    prepareAutomaticDub: async (_file, _original, _translated, _opts, { workDir }) => {
      const folder = join(workDir, 'speaker-assets'); mkdirSync(folder, { recursive: true });
      const sample = join(folder, 'speaker-00.wav'); writeFileSync(sample, 'licensed-test-fixture');
      const alternative = join(folder, 'speaker-00-candidate-01.wav'); writeFileSync(alternative, 'alternative-licensed-test-fixture');
      return {
        workDir, duration: 2, sourceAudio: join(workDir, 'source.wav'), vocalsAudio: join(workDir, 'vocals.wav'), backgroundAudio: join(workDir, 'background.wav'),
        verifiedEngines: ['pyannote', 'speechbrain', 'mlx-whisper', 'ollama', 'demucs'],
        turns: [{ start: 0, end: 1.8, speaker_id: 'SPEAKER_00' }],
        speakers: [{ speaker_id: 'SPEAKER_00', turn_count: 1, embedding: [1, 0], reference: { candidate_id: 'c00', path: sample, transcript: '你好', language: 'zh', duration: 6, score: 94, issues: [], embedding: [1, 0] }, candidates: [
          { candidate_id: 'c00', path: sample, transcript: '你好', language: 'zh', duration: 6, score: 94, issues: [], embedding: [1, 0] },
          { candidate_id: 'c01', path: alternative, transcript: '你好，我是姐姐。', language: 'zh', duration: 7, score: 91, issues: [], embedding: [0.99, 0.01] },
        ] }],
        cues: [{ start: 0, end: 1.8, speakerId: 'SPEAKER_00', speakerIds: ['SPEAKER_00'], overlap: false, confidence: 0.9, sourceText: '你好', text: 'Xin chào' }],
      };
    },
    previewAutomaticVoice: async (_profile, text, output) => writeFileSync(output, `preview:${text}`),
    previewAutomaticVoiceCandidates: async (items, text) => {
      batchPreviewCalls++;
      activeBatchPreviews++; peakBatchPreviews = Math.max(peakBatchPreviews, activeBatchPreviews);
      await tick(10);
      for (const item of items) writeFileSync(item.output, `batch:${item.candidateId}:${text}`);
      activeBatchPreviews--;
      return {
        results: [...items].reverse().map(item => ({ id: item.id, candidateId: item.candidateId, verification: { cosine_similarity: 0.7 }, recognizedText: text, intelligibilityPercent: 100, diagnosticScore: 90, referenceAudit: { reference_audio_passed_to_model: true, reference_text_passed_to_model: true } })),
        metrics: { generation_calls: items.length, cache_hits: 0, elapsed_seconds: 1 },
        rankingNote: 'Chỉ dùng làm gợi ý; cần nghe thử.',
      };
    },
    generateAutomaticDub: async (_file, output, checkpoint) => {
      generated++;
      generatedModelSettings = checkpoint.speakerModels;
      writeFileSync(output, `dub:${checkpoint.cues[0].text}`);
    },
  });
  try {
    const { id } = studio.enqueue({ authorized: true, media: 'episode-01.mp4', kind: 'dub-auto', ttsMode: 'quality' });
    const reviewJob = await waitFor(studio, id, ['needs_review']);
    assert.equal(reviewJob.stage, 'needs_review');
    const review = studio.getSpeakerReview(id);
    assert.equal(review.job.ttsMode, 'quality');
    assert.equal(review.speakers.length, 1);
    assert.equal(review.speakers[0].candidates.length, 2);
    assert.equal(review.speakers[0].candidates[1].candidateId, 'c01');
    assert.match(review.speakers[0].candidates[1].sampleUrl, /candidate=c01/);
    await assert.rejects(() => studio.previewSpeakerCandidate({ authorized: true, jobId: id, speakerId: 'SPEAKER_00', candidateId: 'c01' }), /quyền nhân bản/);
    const candidatePreview = await studio.previewSpeakerCandidate({ authorized: true, voiceAuthorized: true, jobId: id, speakerId: 'SPEAKER_00', candidateId: 'c01' });
    assert.match(candidatePreview.url, /speaker-preview/);
    assert.ok(existsSync(studio.safeSpeakerPreview(id, 'SPEAKER_00', 'c01')));
    await assert.rejects(() => studio.previewSpeakerCandidates({ authorized: true, jobId: id, speakerId: 'SPEAKER_00' }), /quyền nhân bản/);
    const batchPreview = await studio.previewSpeakerCandidates({ authorized: true, voiceAuthorized: true, jobId: id, speakerId: 'SPEAKER_00' });
    assert.equal(batchPreviewCalls, 1);
    assert.equal(batchPreview.results.length, 2);
    assert.match(batchPreview.results[0].url, /candidate=c01/);
    assert.match(batchPreview.results[1].url, /candidate=c00/);
    assert.ok(existsSync(studio.safeSpeakerPreview(id, 'SPEAKER_00', 'c00')));
    await Promise.all([
      studio.previewSpeakerCandidates({ authorized: true, voiceAuthorized: true, jobId: id, speakerId: 'SPEAKER_00' }),
      studio.previewSpeakerCandidates({ authorized: true, voiceAuthorized: true, jobId: id, speakerId: 'SPEAKER_00' }),
    ]);
    assert.equal(batchPreviewCalls, 3);
    assert.equal(peakBatchPreviews, 1);
    const savedTimeline = await studio.saveTimeline({ authorized: true, jobId: id, cues: review.cues.map(cue => ({ ...cue, groundTruthReviewed: true, groundTruthStatus: 'speaker', groundTruthSpeakerId: 'SPEAKER_00' })), speakerModels: { SPEAKER_00: '8bit' } });
    assert.equal(savedTimeline.speakers[0].model, '8bit');
    assert.equal(savedTimeline.cues[0].groundTruthReviewed, true);
    assert.equal(savedTimeline.cues[0].groundTruthStatus, 'speaker');
    assert.equal(savedTimeline.cues[0].groundTruthSpeakerId, 'SPEAKER_00');
    assert.equal(savedTimeline.cues[0].modelSuggestedSpeakerId, 'SPEAKER_00');
    assert.equal(savedTimeline.cues[0].modelConfidenceStatus, 'HIGH_CONFIDENCE');
    assert.equal(savedTimeline.cues[0].speakerConfidenceStatus, 'HIGH_CONFIDENCE');
    await assert.rejects(() => studio.saveTimeline({ authorized: true, jobId: id, cues: review.cues.map(cue => ({ ...cue, groundTruthReviewed: true, groundTruthStatus: 'pending' })) }), /Nhãn ground truth/);
    assert.match(savedTimeline.job.detail, /Đã xác nhận speaker cho 1 câu/);
    assert.throws(() => studio.continueDub({ authorized: true, voiceAuthorized: true, jobId: id }), /chưa được ghép với voice profile/);
    assert.equal(readFileSync(translatedSrt, 'utf8'), translatedBefore);
    const alignedSrt = join(root, '.download-state', 'dubbing', 'jobs', id, 'aligned-translated.srt');
    assert.match(readFileSync(alignedSrt, 'utf8'), /Xin chào/);
    const checkpointDb = new DatabaseSync(join(root, '.download-state/studio.sqlite'));
    const checkpoint = JSON.parse(checkpointDb.prepare('SELECT checkpoint FROM studio_jobs WHERE id=?').get(id).checkpoint);
    const validWorkDir = checkpoint.workDir;
    checkpoint.workDir = join(root, 'outside');
    checkpointDb.prepare('UPDATE studio_jobs SET checkpoint=? WHERE id=?').run(JSON.stringify(checkpoint), id);
    await assert.rejects(() => studio.saveTimeline({ authorized: true, jobId: id, cues: review.cues }), /Checkpoint work directory is invalid/);
    assert.equal(existsSync(join(root, 'outside', 'aligned-translated.srt')), false);
    checkpoint.workDir = validWorkDir;
    checkpointDb.prepare('UPDATE studio_jobs SET checkpoint=? WHERE id=?').run(JSON.stringify(checkpoint), id);
    checkpointDb.close();
    await assert.rejects(() => studio.reviewSpeaker({ authorized: true, jobId: id, speakerId: 'SPEAKER_00', action: 'approve' }), /sự đồng ý/);
    assert.throws(() => studio.continueDub({ authorized: true, jobId: id }), /nhân bản/);
    await assert.rejects(() => studio.reviewSpeakersBulk({ authorized: true, jobId: id, items: [{ speakerId: 'SPEAKER_00', candidateId: 'c01' }] }), /sự đồng ý/);
    const approved = await studio.reviewSpeakersBulk({ authorized: true, voiceAuthorized: true, jobId: id, items: [{ speakerId: 'SPEAKER_00', candidateId: 'c01', characterName: 'Nhân vật A' }] });
    const profileId = approved.speakers[0].assignment.profile_id;
    assert.equal(approved.profiles[0].character_name, 'Nhân vật A');
    assert.equal(readFileSync(studio.safeProfileAudio(profileId), 'utf8'), 'alternative-licensed-test-fixture');
    const preview = await studio.makeVoicePreview({ authorized: true, voiceAuthorized: true, media: 'episode-01.mp4', profileId });
    assert.match(preview.url, /voice-preview/);
    assert.equal(readFileSync(studio.safeVoicePreview(profileId), 'utf8'), 'preview:Xin chào. Đây là giọng thử tiếng Việt.');
    studio.continueDub({ authorized: true, voiceAuthorized: true, jobId: id });
    assert.equal((await waitFor(studio, id, ['done'])).status, 'done');
    assert.deepEqual(generatedModelSettings, { SPEAKER_00: '8bit' });
    const output = input + '.studio-dub.mp4';
    assert.equal(readFileSync(output, 'utf8'), 'dub:Xin chào');
    assert.deepEqual(readFileSync(input), originalBytes);
    studio.regenerateSegment({ authorized: true, voiceAuthorized: true, jobId: id, index: 0, start: 0, end: 1.8, speakerId: 'SPEAKER_00', text: 'Xin chào bạn' });
    assert.equal((await waitFor(studio, id, ['done'])).status, 'done');
    assert.equal(generated, 2);
    assert.equal(readFileSync(output, 'utf8'), 'dub:Xin chào bạn');
    const cache = join(root, '.download-state/dubbing/cache'); mkdirSync(cache, { recursive: true }); writeFileSync(join(cache, `${profileId}-old.wav`), 'cached');
    assert.equal((await studio.revokeProfile({ authorized: true, media: 'episode-01.mp4', profileId })).ok, true);
    assert.equal(studio.voiceLibrary('episode-01.mp4').length, 0);
    assert.equal(existsSync(studio.safeCandidate(id, 'SPEAKER_00')), true);
    assert.throws(() => studio.safeVoicePreview(profileId), /không còn được duyệt/);
    assert.equal(existsSync(join(cache, `${profileId}-old.wav`)), false);
    assert.deepEqual(readFileSync(input), originalBytes);
  } finally { await studio.close(); rmSync(root, { recursive: true, force: true }); }
});

test('review drafts persist separately, split translation import stays keyed to immutable source cue IDs', { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-review-draft-'));
  const input = video(root), translatedSrt = input + '.translated.srt';
  writeFileSync(translatedSrt, 'original-translated-srt');
  let db;
  const studio = createStudio(root, {
    speakerReady: () => true, voiceReady: () => true,
    prepareAutomaticDub: async (_file, _original, _translated, _opts, { workDir }) => {
      mkdirSync(workDir, { recursive: true });
      return { workDir, duration: 2, sourceAudio: '', vocalsAudio: '', backgroundAudio: '', verifiedEngines: [],
        speakers: [{ speaker_id: 'SPEAKER_00', turn_count: 2, candidates: [], embedding: null }],
        cues: [
          { start: .1, end: 1.2, speakerId: 'SPEAKER_00', speakerConfidenceStatus: 'MEDIUM_CONFIDENCE', sourceCueId: 'source-1', sourceText: '你好', text: 'Xin chào' },
          { start: 1.25, end: 1.9, speakerId: 'SPEAKER_00', speakerConfidenceStatus: 'HIGH_CONFIDENCE', sourceCueId: 'source-2', sourceText: '再见', text: 'Tạm biệt' },
        ] };
    },
  });
  try {
    const { id } = studio.enqueue({ authorized: true, media: 'episode-01.mp4', kind: 'dub-auto' });
    await waitFor(studio, id, ['needs_review']);
    const original = studio.getSpeakerReview(id), draft = original.cues.map(cue => ({ ...cue }));
    draft[0].text = 'Xin chào bạn'; draft[0].start = .15; draft[1].text = 'Tạm biệt nhé';
    let saved = studio.saveReviewDraft({ jobId: id, cues: draft });
    assert.equal(saved.cues[0].text, 'Xin chào bạn');
    db = new DatabaseSync(join(root, '.download-state/studio.sqlite'));
    let checkpoint = JSON.parse(db.prepare('SELECT checkpoint FROM studio_jobs WHERE id=?').get(id).checkpoint);
    assert.equal(checkpoint.cues[0].text, 'Xin chào');
    assert.equal(checkpoint.reviewDraft.cues[0].text, 'Xin chào bạn');
    assert.equal(checkpoint.reviewDraft.cues[1].text, 'Tạm biệt nhé');

    const split = [
      { ...saved.cues[0], cueId: 'cue-0:split-0', originalIndex: 0, start: .15, end: .65, sourceText: '你', text: 'Chào', translationSplit: true },
      { ...saved.cues[0], cueId: 'cue-0:split-1', originalIndex: 0, start: .65, end: 1.2, sourceText: '好', text: 'bạn', translationSplit: true },
      { ...saved.cues[1], originalIndex: 1 },
    ];
    saved = await studio.saveTimeline({ authorized: true, jobId: id, cues: split });
    assert.equal(saved.cues.length, 3);
    assert.ok(saved.timelineUpdatedAt);
    assert.equal(saved.cues[2].text, 'Tạm biệt nhé');
    assert.equal(readFileSync(translatedSrt, 'utf8'), 'original-translated-srt');
    checkpoint = JSON.parse(db.prepare('SELECT checkpoint FROM studio_jobs WHERE id=?').get(id).checkpoint);
    assert.equal(checkpoint.sourceCueIndex.length, 2);
    assert.equal(checkpoint.sourceCueIndex[0].sourceText, '你好');
    assert.equal(checkpoint.cues[0].evaluationBaseline.sourceText, '你好');

    const imported = studio.importTranslationReview({ authorized: true, jobId: id, cues: [
      { sourceCueId: 'source-1', segments: [{ start: .1, end: 1.2, text: 'Xin chào nha' }] },
      { sourceCueId: 'source-2', segments: [{ start: 1.25, end: 1.9, text: 'Gặp lại' }] },
    ] });
    assert.equal(imported.cues.length, 3);
    assert.ok(imported.cues.slice(0, 2).every(cue => cue.translationProposal?.sourceCueId === 'source-1'));
    assert.equal(imported.cues[2].translationProposal?.sourceCueId, 'source-2');
  } finally { db?.close(); await studio.close(); rmSync(root, { recursive: true, force: true }); }
});

test('failed dubbing generation resumes from the reviewed checkpoint without reanalysis', { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-dub-resume-'));
  const input = video(root); let attempts = 0, prepared = 0;
  const studio = createStudio(root, {
    speakerReady: () => true, voiceReady: () => true,
    prepareAutomaticDub: async (_file, _original, _translated, _opts, { workDir }) => {
      prepared++; mkdirSync(workDir, { recursive: true });
      return { workDir, duration: 2, sourceAudio: '', vocalsAudio: '', backgroundAudio: '', verifiedEngines: [],
        speakers: [{ speaker_id: 'SPEAKER_00', turn_count: 0, candidates: [], embedding: null }],
        cues: [{ start: 0, end: 1, speakerId: null, sourceCueId: 'source-1', sourceText: '', text: '[Nhạc nền] / no speech' }] };
    },
    generateAutomaticDub: async (_file, output) => {
      attempts++;
      if (attempts === 1) throw Error('temporary local TTS failure');
      writeFileSync(output, 'resumed-dub');
    },
  });
  try {
    const { id } = studio.enqueue({ authorized: true, media: 'episode-01.mp4', kind: 'dub-auto' });
    await waitFor(studio, id, ['needs_review']);
    const review = studio.getSpeakerReview(id);
    await studio.saveTimeline({ authorized: true, jobId: id, cues: review.cues.map(cue => ({ ...cue, groundTruthReviewed: true, groundTruthStatus: 'no_speech' })) });
    studio.continueDub({ authorized: true, voiceAuthorized: true, jobId: id });
    const failed = await waitFor(studio, id, ['needs_review']);
    assert.match(failed.detail, /temporary local TTS failure/);
    assert.equal(prepared, 1);
    studio.continueDub({ authorized: true, voiceAuthorized: true, jobId: id });
    assert.equal((await waitFor(studio, id, ['done'])).status, 'done');
    assert.equal(attempts, 2); assert.equal(prepared, 1);
    assert.equal(readFileSync(input + '.studio-dub.mp4', 'utf8'), 'resumed-dub');
  } finally { await studio.close(); rmSync(root, { recursive: true, force: true }); }
});

test('audio preview refuses to label source audio as a missing Demucs vocals stem', { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-cue-preview-'));
  video(root);
  const studio = createStudio(root, {
    speakerReady: () => true, voiceReady: () => true,
    prepareAutomaticDub: async (_file, _original, _translated, _opts, { workDir }) => {
      mkdirSync(workDir, { recursive: true });
      const sourceAudio = join(workDir, 'source.wav');
      const generated = spawnSync('ffmpeg', ['-v','error','-f','lavfi','-i','sine=frequency=440:sample_rate=16000','-t','2','-c:a','pcm_s16le',sourceAudio]);
      assert.equal(generated.status, 0, generated.stderr?.toString());
      return { workDir, duration: 2, sourceAudio, vocalsAudio: null, backgroundAudio: '', verifiedEngines: [],
        speakers: [{ speaker_id: 'SPEAKER_00', turn_count: 1, candidates: [] }],
        cues: [{ start: .2, end: 1, speakerId: 'SPEAKER_00', sourceCueId: 'source-1', sourceText: '你好', text: 'Xin chào' }] };
    },
  });
  try {
    const { id } = studio.enqueue({ authorized: true, media: 'episode-01.mp4', kind: 'dub-auto' });
    await waitFor(studio, id, ['needs_review']);
    const sourcePreview = await studio.getCueAudio(id, 0, .3, .7, 'source');
    assert.equal(existsSync(sourcePreview), true);
    await assert.rejects(() => studio.getCueAudio(id, 0, .3, .7, 'vocals'), /Không có audio Demucs vocals/);
  } finally { await studio.close(); rmSync(root, { recursive: true, force: true }); }
});

test('opt-in episode rendering releases the AI lane and cancel reaches handed-off job', {timeout:30000}, async()=>{
  const root=mkdtempSync(join(tmpdir(),'studio-render-lane-'));
  video(root); video(root,'episode-02.mp4');
  const old=process.env.STUDIO_PARALLEL_EPISODES;
  process.env.STUDIO_PARALLEL_EPISODES='1';
  let releaseFirst, enteredSecond=false, firstStarts=0;
  const firstRender=new Promise(resolve=>{releaseFirst=resolve;});
  const studio=createStudio(root,{
    speakerReady:()=>true,voiceReady:()=>true,
    prepareAutomaticDub:async(_file,_original,_translated,_opts,{workDir})=>{
      mkdirSync(workDir,{recursive:true});
      return {workDir,duration:2,sourceAudio:'',vocalsAudio:'',backgroundAudio:'',verifiedEngines:[],
        speakers:[{speaker_id:'SPEAKER_00',turn_count:0,candidates:[],embedding:null}],
        cues:[{start:0,end:1,speakerId:null,sourceCueId:'source-1',sourceText:'',text:'[Nhạc nền]'}]};
    },
    generateAutomaticDub:async(file,output,_cp,_assignments,_opts,{signal,onRenderReady})=>{
      if(file.endsWith('episode-01.mp4')){
        firstStarts++; onRenderReady(); await firstRender; signal.throwIfAborted();
      }else{enteredSecond=true;onRenderReady();}
      writeFileSync(output,'test-render');
    },
  });
  try{
    const ids=[];
    for(const media of ['episode-01.mp4','episode-02.mp4']){
      const {id}=studio.enqueue({authorized:true,media,kind:'dub-auto'});ids.push(id);
      await waitFor(studio,id,['needs_review']);
      const review=studio.getSpeakerReview(id);
      await studio.saveTimeline({authorized:true,jobId:id,cues:review.cues.map(c=>({...c,groundTruthReviewed:true,groundTruthStatus:'no_speech'}))});
    }
    studio.continueDub({authorized:true,voiceAuthorized:true,jobId:ids[0]});
    studio.continueDub({authorized:true,voiceAuthorized:true,jobId:ids[1]});
    await waitFor(studio,ids[1],['done']);
    assert.equal(enteredSecond,true);
    assert.equal(firstStarts,1);
    assert.equal(studio.snapshot().jobs.find(job=>job.id===ids[0]).status,'running');
    assert.ok(studio.snapshot().rendering.includes(ids[0]));
    studio.cancel(ids[0]);releaseFirst();
    await waitFor(studio,ids[0],['canceled']);
    assert.equal(existsSync(join(root,'episode-01.mp4.studio-dub.mp4')),false);
  }finally{
    releaseFirst();await studio.close();
    if(old===undefined)delete process.env.STUDIO_PARALLEL_EPISODES;else process.env.STUDIO_PARALLEL_EPISODES=old;
    rmSync(root,{recursive:true,force:true});
  }
});

test('revoking a profile cancels its render while shutdown stops the other GPU task', { timeout: 30000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'studio-render-revoke-'));
  const old = process.env.STUDIO_PARALLEL_EPISODES;
  process.env.STUDIO_PARALLEL_EPISODES = '1';
  const entered = Promise.withResolvers();
  const stopped = [];
  const studio = createStudio(root, {
    speakerReady: () => true, voiceReady: () => true,
    prepareAutomaticDub: async (_file, _orig, _translated, _opts, { workDir }) => {
      const folder = join(workDir, 'speaker-assets');
      mkdirSync(folder, { recursive: true });
      const path = join(folder, 'ref.wav');
      writeFileSync(path, 'fixture');
      const candidate = { candidate_id: 'c01', path, transcript: 'fixture', language: 'zh',
        duration: 7, score: 94, issues: [], embedding: [1, 0] };
      return { workDir, duration: 2, verifiedEngines: [],
        speakers: [{ speaker_id: 'SPEAKER_00', reference: candidate, candidates: [candidate], turn_count: 1 }],
        cues: [{ start: 0, end: 1, speakerId: 'SPEAKER_00', confidence: .95, text: 'Xin chào' }] };
    },
    generateAutomaticDub: async (file, _output, _cp, _assignments, _opts, { signal, onRenderReady }) => {
      if (file.endsWith('first.mp4')) assert.equal(onRenderReady(), true);
      else entered.resolve();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      stopped.push(file);
      signal.throwIfAborted();
    },
  });
  let closed = false;
  t.after(async () => {
    if (!closed) await studio.close();
    if (old === undefined) delete process.env.STUDIO_PARALLEL_EPISODES;
    else process.env.STUDIO_PARALLEL_EPISODES = old;
    rmSync(root, { recursive: true, force: true });
  });
  const jobs = [];
  for (const media of ['first.mp4', 'second.mp4']) {
    video(root, media);
    const { id } = studio.enqueue({ authorized: true, media, kind: 'dub-auto' });
    await waitFor(studio, id, ['needs_review']);
    const review = await studio.reviewSpeaker({ authorized: true, voiceAuthorized: true,
      jobId: id, speakerId: 'SPEAKER_00', action: 'approve', candidateId: 'c01' });
    jobs.push({ jobId: id, profileId: review.speakers[0].assignment.profile_id, media });
  }
  for (const job of jobs) studio.continueDub({ authorized: true, voiceAuthorized: true, ...job });
  await entered.promise;
  await studio.revokeProfile({ authorized: true, ...jobs[0] });
  assert.deepEqual(stopped, [join(root, 'first.mp4')]);
  assert.equal(studio.snapshot().active, jobs[1].jobId);
  assert.equal(studio.snapshot().rendering.length, 0);
  await studio.close();
  closed = true;
  assert.deepEqual(stopped, [join(root, 'first.mp4'), join(root, 'second.mp4')]);
  const db = new DatabaseSync(join(root, '.download-state/studio.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM studio_jobs WHERE status='canceled'").get().n, 2);
  } finally { db.close(); }
});
