import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile, unlink, link, rename, copyFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseSrt, toSrt, translateCues, ollamaRequest, unloadOllama } from './subtitles.js';
import { assertPairedSubtitles, inspectSourceCues, inspectTranslation, guardAlignedTiming, markQualityReview } from './subtitle-quality.js';
import { pendingQuality, applyVisualEvidence } from './episode-quality.js';
import { createReadStream } from 'node:fs';
import { addHybridSpeakerEvidence, alignCuesToSpeech, alignCuesToWords, chooseAlignedSpeakerCue, mapCuesToSpeakers, rankProfileMatches, rankSeriesProfileCentroids, referenceTranscriptIssues, speakerConfidenceThresholds, splitCueAtSpeakerChanges, temporalSpeakerCoverage, transcriptSimilarity } from './speakers.js';
import { runVoice, stopVoiceWorker } from './voice-worker.js';
import { atomicText, dubbingPythonPath, probe, pythonPath, run, speakerPythonPath, transcribe, voicePythonPath } from './studio-engine.js';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const trimText = text => String(text || '').trim();
export function referenceCandidateTranscript(transcripts, speakerId, candidate) {
  return transcripts.get(candidate.candidate_key || `${speakerId}:${candidate.candidate_id}`) || transcripts.get(candidate.candidate_id) || {};
}

export function scoreReferenceTranscript(candidate, transcript, expectedLanguage) {
  const text = trimText(transcript?.transcript);
  const language = String(transcript?.language || expectedLanguage || '').toLowerCase();
  const han = (text.match(/\p{Script=Han}/gu) || []).length;
  const latinWords = (text.match(/[\p{Script=Latin}\p{N}]+/gu) || []).length;
  const units = expectedLanguage === 'zh' ? han : latinWords || (text.match(/[\p{L}\p{N}]+/gu) || []).length;
  const speechSeconds = Number(candidate.speech_seconds) || 0;
  const asrSeconds = Number(transcript?.speech_seconds) || 0;
  const rate = units / Math.max(speechSeconds, 0.25);
  const lower = expectedLanguage === 'zh' ? 1.2 : 0.55;
  const upper = expectedLanguage === 'zh' ? 8.5 : 4.2;
  const rateScore = units < 6 ? 0 : Math.max(0, Math.min(1, 1 - Math.max(0, lower - rate, rate - upper) / upper));
  const coverage = asrSeconds > 0 && speechSeconds > 0 ? asrSeconds / speechSeconds : 0;
  const coverageScore = coverage >= 0.35 && coverage <= 1.35 ? 1 : Math.max(0, 1 - Math.min(Math.abs(coverage - 0.75), 1.2) / 1.2);
  const expected = expectedLanguage === 'auto' ? '' : expectedLanguage;
  const languageMatches = !expected || language === expected || (expected === 'zh' && ['zh', 'zh-cn', 'zh-tw'].includes(language));
  const score = Math.round(100 * (0.55 * rateScore + 0.3 * coverageScore + 0.15 * (languageMatches ? 1 : 0)));
  const issues = [];
  if (units < 6) issues.push('transcript_too_short');
  if (!languageMatches) issues.push('transcript_language_mismatch');
  if (speechSeconds >= 4 && (coverage < 0.3 || coverage > 1.5)) issues.push('transcript_duration_mismatch');
  if (rate < lower * 0.5 || rate > upper * 1.5) issues.push('transcript_rate_mismatch');
  return { score, issues, language, transcript: text, speech_seconds: speechSeconds, transcript_speech_seconds: asrSeconds, units_per_speech_second: Number(rate.toFixed(3)) };
}

async function transcribeCandidates(candidates, workDir, opts, { signal } = {}) {
  const items = candidates.filter(candidate => candidate?.path).map(candidate => {
    const stats = statSync(candidate.path);
    const candidateKey = candidate.candidate_key || `${candidate.speaker_id || 'SPEAKER_UNKNOWN'}:${candidate.candidate_id || candidate.path}`;
    return { candidate_id: candidate.candidate_id, candidate_key: candidateKey, path: candidate.path, size: stats.size, mtimeMs: stats.mtimeMs };
  });
  if (!items.length) return new Map();
  const input = resolve(workDir, 'reference-candidates.json');
  const output = resolve(workDir, 'reference-candidate-transcripts.json');
  const cachePath = resolve(workDir, 'reference-candidate-transcripts-cache.json');
  const cacheKey = JSON.stringify({ model: opts.whisperModel, language: opts.source, items: items.map(({ candidate_key, path, size, mtimeMs }) => ({ candidate_key, path, size, mtimeMs })) });
  if (existsSync(cachePath)) {
    try { const cached = JSON.parse(await readFile(cachePath, 'utf8')); if (cached.cacheKey === cacheKey) return new Map((cached.results || []).map(item => [item.candidate_key || item.candidate_id, item])); } catch {}
  }
  await atomicText(input, JSON.stringify({ items: items.map(({ candidate_id, candidate_key, path }) => ({ candidate_id, candidate_key, path })) }), { replace: true });
  await run(pythonPath(), [resolve(project, 'scripts/transcribe_candidates.py'), input, output, '--model', opts.whisperModel, '--language', opts.source], { signal, timeout: 6 * 3600000 });
  const result = JSON.parse(await readFile(output, 'utf8'));
  await atomicText(cachePath, JSON.stringify({ cacheKey, results: result.results || [] }), { replace: true });
  return new Map((result.results || []).map(item => [item.candidate_key || item.candidate_id, item]));
}

async function transcribeReviewTargets(targets, sourceAudio, vocalsAudio, workDir, opts, { signal, progress } = {}) {
  if (!targets.length) return [];
  const paths = [sourceAudio, vocalsAudio];
  const audioStats = paths.map(path => {
    const { size, mtimeMs } = statSync(path);
    return { path, size, mtimeMs };
  });
  const cacheKey = createHash('sha256').update(JSON.stringify({ algorithm: 'pcm-window-v2', model: opts.whisperModel, language: opts.source, audio: audioStats, targets })).digest('hex');
  const cachePath = resolve(workDir, 'hybrid-targeted-asr-cache.json');
  if (existsSync(cachePath)) {
    try {
      const cached = JSON.parse(await readFile(cachePath, 'utf8'));
      if (cached.cacheKey === cacheKey) return cached.results || [];
    } catch {}
  }
  const input = resolve(workDir, 'hybrid-targeted-asr.json');
  const output = resolve(workDir, 'hybrid-targeted-asr-output.json');
  await atomicText(input, JSON.stringify({ tracks: { source: sourceAudio, vocals: vocalsAudio }, targets }), { replace: true });
  progress?.(0, 'Whisper kiểm tra ' + targets.length + ' câu yếu trên audio gốc và vocals');
  await run(pythonPath(), [resolve(project, 'scripts/transcribe_targeted_fast.py'), input, output, '--model', opts.whisperModel, '--language', opts.source], { signal, timeout: 6 * 3600000 });
  const result = JSON.parse(await readFile(output, 'utf8'));
  await atomicText(cachePath, JSON.stringify({ cacheKey, results: result.targets || [] }), { replace: true });
  return result.targets || [];
}

async function embedReviewTargets(audio, trackName, targets, workDir, { signal } = {}) {
  if (!targets.length) return [];
  const stats = statSync(audio);
  const cacheKey = createHash('sha256').update(JSON.stringify({ stage: 'ecapa', trackName, audio, size: stats.size, mtimeMs: stats.mtimeMs, targets })).digest('hex');
  const cachePath = resolve(workDir, `hybrid-${trackName}-embedding-cache.json`);
  if (existsSync(cachePath)) {
    try { const cached = JSON.parse(await readFile(cachePath, 'utf8')); if (cached.cacheKey === cacheKey && cached.results?.length === targets.length) return cached.results; } catch {}
  }
  const manifest = resolve(workDir, 'hybrid-' + trackName + '-embedding-input.json');
  const output = resolve(workDir, 'hybrid-' + trackName + '-embedding-output.json');
  await atomicText(manifest, JSON.stringify({ segments: targets.map(target => ({ start: target.start, end: target.end })) }), { replace: true });
  await run(speakerPythonPath(), [resolve(project, 'scripts/speaker_pipeline.py'), 'embed-segments', audio, manifest, output], { signal, timeout: 6 * 3600000 });
  const result = JSON.parse(await readFile(output, 'utf8')).embeddings || [];
  await atomicText(cachePath, JSON.stringify({ cacheKey, results: result }), { replace: true });
  return result;
}

async function detectReviewVad(audio, trackName, targets, workDir, { signal } = {}) {
  if (!targets.length) return [];
  const stats = statSync(audio);
  const cacheKey = createHash('sha256').update(JSON.stringify({ stage: 'vad-energy', trackName, audio, size: stats.size, mtimeMs: stats.mtimeMs, targets })).digest('hex');
  const cachePath = resolve(workDir, `hybrid-${trackName}-vad-cache.json`);
  if (existsSync(cachePath)) {
    try { const cached = JSON.parse(await readFile(cachePath, 'utf8')); if (cached.cacheKey === cacheKey && cached.results?.length === targets.length) return cached.results; } catch {}
  }
  const manifest = resolve(workDir, 'hybrid-' + trackName + '-vad-input.json');
  const output = resolve(workDir, 'hybrid-' + trackName + '-vad-output.json');
  await atomicText(manifest, JSON.stringify({ segments: targets.map(target => ({ start: target.start, end: target.end })) }), { replace: true });
  await run(speakerPythonPath(), [resolve(project, 'scripts/speaker_pipeline.py'), 'vad-segments', audio, manifest, output], { signal, timeout: 6 * 3600000 });
  const result = JSON.parse(await readFile(output, 'utf8')).segments || [];
  await atomicText(cachePath, JSON.stringify({ cacheKey, results: result }), { replace: true });
  return result;
}

export async function prepareAutomaticDub(file, originalSubtitle, translatedSubtitle, opts, { signal, progress = () => {}, workDir, profiles = [] } = {}) {
  if (opts.target !== 'vi') throw Error('Lồng tiếng tự động hiện yêu cầu tiếng Việt làm ngôn ngữ đích.');
  await mkdir(workDir, { recursive: true });
  const duration = (await probe(file, signal)).duration;
  const completeAudio = async path => {
    if (!existsSync(path)) return false;
    try { const audio = await probe(path, signal); return audio.audio && audio.duration > 0 && Math.abs(audio.duration - duration) <= Math.max(1, duration * 0.01); }
    catch { return false; }
  };
  const sourceAudio = resolve(workDir, 'source.wav');
  if (!await completeAudio(sourceAudio)) {
    await unlink(sourceAudio).catch(() => {});
    progress(3, 'Tách âm thanh video');
    await run('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-i', file, '-map', '0:a:0', '-vn', '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le', sourceAudio], { signal });
  }
  const stemDir = resolve(workDir, 'stems');
  const vocalsAudio = resolve(stemDir, 'htdemucs', 'source', 'vocals.wav');
  const backgroundAudio = resolve(stemDir, 'htdemucs', 'source', 'no_vocals.wav');
  if (!await completeAudio(vocalsAudio) || !await completeAudio(backgroundAudio)) {
    await rm(stemDir, { recursive: true, force: true });
    progress(8, 'Demucs đang tách lời thoại và nhạc nền');
    const mps = process.env.STUDIO_DEMUCS_DEVICE ? process.env.STUDIO_DEMUCS_DEVICE === 'mps' : spawnSync(dubbingPythonPath(), ['-c', 'import torch; raise SystemExit(0 if torch.backends.mps.is_available() else 1)'], { stdio: 'ignore', timeout: 10000 }).status === 0;
    const args = ['-m', 'demucs', '--two-stems', 'vocals', '--device', mps ? 'mps' : 'cpu', '--name', 'htdemucs', '--out', stemDir, sourceAudio];
    try { await run(dubbingPythonPath(), args, { signal, timeout: 6 * 3600000 }); }
    catch (error) {
      if (!mps || signal?.aborted) throw error;
      await rm(stemDir, { recursive: true, force: true });
      await run(dubbingPythonPath(), ['-m', 'demucs', '--two-stems', 'vocals', '--device', 'cpu', '--name', 'htdemucs', '--out', stemDir, sourceAudio], { signal, timeout: 6 * 3600000 });
    }
  }
  if (!existsSync(vocalsAudio) || !existsSync(backgroundAudio)) throw Error('Demucs không tạo đủ track lời thoại và nhạc nền.');

  progress(18, 'Pyannote đang phân biệt người nói trên audio gốc');
  const analysisPath = resolve(workDir, 'speakers-source-audio.json');
  if (!existsSync(analysisPath)) await run(speakerPythonPath(), [resolve(project, 'scripts/speaker_pipeline.py'), sourceAudio, vocalsAudio, resolve(workDir, 'speaker-assets'), analysisPath], { signal, timeout: 6 * 3600000 });
  const analysis = JSON.parse(await readFile(analysisPath, 'utf8'));
  const verifiedEngines = ['demucs'];
  if (analysis.pyannote_verified) verifiedEngines.push('pyannote');
  if (analysis.speechbrain_verified) verifiedEngines.push('speechbrain');
  progress(35, 'Đang nhận diện lời thoại và tạo transcript mẫu giọng');
  let sourceCues;
  if (existsSync(originalSubtitle)) sourceCues = parseSrt(await readFile(originalSubtitle, 'utf8'));
  else {
    await transcribe(sourceAudio, originalSubtitle, opts, { signal, progress: p => progress(35 + Math.round(p * 0.18), 'MLX Whisper đang nhận diện lời thoại') });
    sourceCues = parseSrt(await readFile(originalSubtitle, 'utf8'));
    verifiedEngines.push('mlx-whisper');
  }
  const sourceOrder = sourceCues.map((sourceCue, index) => ({ sourceCue, index })).sort((a, b) => a.sourceCue.start - b.sourceCue.start || a.sourceCue.end - b.sourceCue.end || a.index - b.index);
  sourceCues = sourceOrder.map(item => item.sourceCue);
  const referenceCandidates = (analysis.speakers || []).flatMap(speaker => {
    if (!Array.isArray(speaker.candidates) || !speaker.candidates.length) {
      if (!speaker.reference) return [];
      speaker.candidates = [{ ...speaker.reference, candidate_id: speaker.reference.candidate_id || 'c00' }];
    }
    return speaker.candidates.map(candidate => ({
      ...candidate,
      speaker_id: speaker.speaker_id,
      candidate_key: `${speaker.speaker_id}:${candidate.candidate_id}`,
    }));
  });
  const candidateTranscripts = await transcribeCandidates(referenceCandidates, workDir, opts, { signal });
  if (referenceCandidates.length) verifiedEngines.push('mlx-whisper');
  for (const speaker of analysis.speakers || []) {
    if (speaker.candidates?.length) {
      const evaluated = speaker.candidates.map(candidate => {
        const transcript = referenceCandidateTranscript(candidateTranscripts, speaker.speaker_id, candidate);
        const quality = scoreReferenceTranscript(candidate, transcript, opts.source);
        const audioIssues = candidate.audio_issues || candidate.issues || [];
        const issues = [...new Set([...audioIssues, ...quality.issues, ...referenceTranscriptIssues(quality.transcript)])];
        const audioScore = Number(candidate.audio_score ?? candidate.score) || 0;
        return { ...candidate, audio_score: audioScore, transcript_score: quality.score, score: Math.round(0.65 * audioScore + 0.35 * quality.score), transcript: quality.transcript, language: quality.language, transcript_speech_seconds: quality.transcript_speech_seconds, units_per_speech_second: quality.units_per_speech_second, issues };
      }).sort((a, b) => (Number(a.issues.length === 0) - Number(b.issues.length === 0)) || a.score - b.score).reverse();
      speaker.candidates = evaluated;
      speaker.reference = evaluated.find(candidate => !candidate.issues.length) || evaluated[0];
      speaker.embedding = speaker.reference.embedding || speaker.embedding || null;
      await atomicText(analysisPath, JSON.stringify(analysis), { replace: true });
    }
    speaker.matches = rankProfileMatches(speaker.embedding, profiles).slice(0, 3);
    speaker.seriesMatchSuggestions = rankSeriesProfileCentroids(speaker.embedding, profiles).slice(0, 3);
  }
  let translated;
  if (existsSync(translatedSubtitle)) {
    const stored = parseSrt(await readFile(translatedSubtitle, 'utf8'));
    if (stored.length !== sourceCues.length) throw Error('SRT gốc và SRT dịch khác số câu; cần khôi phục hoặc dịch lại.');
    translated = sourceOrder.map(item => stored[item.index]);
    assertPairedSubtitles(sourceCues, translated);
  } else {
    progress(58, 'Ollama đang dịch gọn theo thời lượng từng câu');
    translated = await translateCues(sourceCues, { model: opts.model, source: opts.source, target: 'vi', batchSize: opts.batchSize, request: ollamaRequest, signal, fitDurations: true, after: () => unloadOllama(opts.model) });
    await atomicText(translatedSubtitle, toSrt(translated));
    verifiedEngines.push('ollama');
  }
  const chronological = sourceCues.map((sourceCue, index) => ({ sourceCue, translatedCue: translated[index], index })).sort((a, b) => a.sourceCue.start - b.sourceCue.start || a.sourceCue.end - b.sourceCue.end || a.index - b.index);
  sourceCues = chronological.map(item => item.sourceCue);
  translated = chronological.map(item => item.translatedCue);
  assertPairedSubtitles(sourceCues, translated);
  const sourceQuality = inspectSourceCues(sourceCues, opts.source);
  const translationQuality = inspectTranslation(translated, 'vi');
  let speechSegments = [];
  let speechWords = [];
  const sourceAsrPath = resolve(workDir, 'source-asr-word-chunks.json');
  const exclusiveTurns = analysis.exclusive_turns || [];
  const threshold = speakerConfidenceThresholds();
  if (mapCuesToSpeakers(sourceCues, analysis.turns || [], { exclusiveTurns }).some(cue => cue.speakerConfidenceStatus !== 'HIGH_CONFIDENCE')) {
    let hasWordTimes = false;
    if (existsSync(sourceAsrPath)) {
      try { hasWordTimes = (JSON.parse(await readFile(sourceAsrPath, 'utf8')).words || []).length > 0; } catch {}
    }
    if (!hasWordTimes) {
      progress(52, 'MLX Whisper đang căn chỉnh lời thoại với âm thanh gốc');
      await run(pythonPath(), [resolve(project, 'scripts/transcribe_chunks.py'), sourceAudio, sourceAsrPath, '--model', opts.whisperModel, '--language', opts.source], { signal, timeout: 6 * 3600000 });
    }
    const speechData = JSON.parse(await readFile(sourceAsrPath, 'utf8'));
    speechSegments = speechData.segments || [];
    speechWords = speechData.words || speechSegments.flatMap(segment => segment.words || []);
    if (!verifiedEngines.includes('mlx-whisper')) verifiedEngines.push('mlx-whisper');
  }
  const originalMapping = mapCuesToSpeakers(sourceCues, analysis.turns || [], { exclusiveTurns });
  const proposedAlignment = speechWords.length ? alignCuesToWords(sourceCues, { segments: speechSegments, words: speechWords }) : alignCuesToSpeech(sourceCues, speechSegments);
  const alignedSourceCues = guardAlignedTiming(sourceCues, proposedAlignment, { duration });
  const alignedMapping = mapCuesToSpeakers(alignedSourceCues, analysis.turns || [], { exclusiveTurns });
  const mapped = alignedMapping.map((cue, index) => chooseAlignedSpeakerCue(originalMapping[index], cue));
  const targetedReasons = new Set(['no_diarized_speech', 'low_temporal_coverage']);
  const targetedIndices = mapped.map((cue, index) => (targetedReasons.has(cue.speakerConfidenceReason) || sourceQuality[index].length) ? index : null).filter(Number.isInteger);
  const targetedReasonCounts = targetedIndices.reduce((counts, index) => {
    const reason = mapped[index].speakerConfidenceReason || 'unspecified';
    counts[reason] = (counts[reason] || 0) + 1;
    return counts;
  }, {});
  const targets = targetedIndices.map(index => ({ index, start: mapped[index].start, end: mapped[index].end, text: sourceCues[index].text }));
  const targetedResults = await transcribeReviewTargets(targets, sourceAudio, vocalsAudio, workDir, opts, {
    signal, progress: (p, text) => progress(52 + Math.round(p * 0.08), text),
  });
  if (targetedResults.length && !verifiedEngines.includes('mlx-whisper')) verifiedEngines.push('mlx-whisper');
  const targetedByIndex = new Map();
  for (const item of targetedResults) {
    if (!targetedByIndex.has(item.index)) targetedByIndex.set(item.index, {});
    targetedByIndex.get(item.index)[item.track] = item;
  }
  let targetWordAlignments = 0;
  for (const index of targetedIndices) {
    const evidence = targetedByIndex.get(index) || {};
    const sourceText = evidence.source?.transcript || '';
    const vocalsText = evidence.vocals?.transcript || '';
    const sourceScore = transcriptSimilarity(sourceCues[index].text, sourceText);
    const vocalsScore = transcriptSimilarity(sourceCues[index].text, vocalsText);
    const trackAgreement = sourceText && vocalsText ? transcriptSimilarity(sourceText, vocalsText) : 0;
    if (sourceScore < 0.75 || vocalsScore < 0.75 || trackAgreement < 0.65) continue;
    const best = sourceScore >= vocalsScore ? evidence.source : evidence.vocals;
    const aligned = alignCuesToWords([sourceCues[index]], { segments: [], words: best?.words || [] })[0];
    if (!aligned.alignment || aligned.alignment.level !== 'word') continue;
    targetWordAlignments++;
    const remapped = mapCuesToSpeakers([aligned], analysis.turns || [], { exclusiveTurns })[0];
    const previous = mapped[index];
    const previousSuggestion = previous.speakerId || previous.suggestedSpeakerId;
    if (previousSuggestion && remapped.speakerId && previousSuggestion !== remapped.speakerId) {
      mapped[index] = {
        ...previous, speakerId: null, suggestedSpeakerId: null,
        speakerIds: [...new Set([...(previous.speakerIds || []), previousSuggestion, remapped.speakerId])],
        speakerConfirmed: false, speakerConfidenceStatus: 'LOW_CONFIDENCE',
        speakerConfidenceReason: 'hybrid_evidence_conflict',
      };
    } else if (remapped.speakerId) {
      mapped[index] = { ...remapped, alignment: aligned.alignment, sourceText: sourceCues[index].text };
    }
  }
  const reviewIndices = mapped.map((cue, index) => {
    const selectedLow = targetedReasons.has(cue.speakerConfidenceReason);
    const proposedMedium = cue.speakerConfidenceStatus === 'MEDIUM_CONFIDENCE' && Boolean(cue.speakerId || cue.suggestedSpeakerId);
    return !cue.overlap && (selectedLow || proposedMedium) ? index : null;
  }).filter(Number.isInteger);
  const embeddingTargets = reviewIndices.map(index => ({ index, start: mapped[index].start, end: mapped[index].end }));
  const embeddingEligible = embeddingTargets.filter(target => target.end - target.start >= 0.8);
  const sourceVectors = await embedReviewTargets(sourceAudio, 'source', embeddingEligible, workDir, { signal });
  const vocalsVectors = await embedReviewTargets(vocalsAudio, 'vocals', embeddingEligible, workDir, { signal });
  const sourceVad = await detectReviewVad(sourceAudio, 'source', reviewIndices.map(index => ({ start: mapped[index].start, end: mapped[index].end })), workDir, { signal });
  const vocalsVad = await detectReviewVad(vocalsAudio, 'vocals', reviewIndices.map(index => ({ start: mapped[index].start, end: mapped[index].end })), workDir, { signal });
  if (embeddingEligible.length && !verifiedEngines.includes('speechbrain')) verifiedEngines.push('speechbrain');
  const speakerReferences = (analysis.speakers || [])
    .filter(speaker => Array.isArray(speaker.embedding) && speaker.embedding.length)
    .map(speaker => ({ id: speaker.speaker_id, embedding: speaker.embedding }));
  const embeddingPosition = new Map(embeddingEligible.map((target, position) => [target.index, position]));
  const reviewPosition = new Map(reviewIndices.map((index, position) => [index, position]));
  let corroboratedCount = 0, conflictCount = 0, mediumAnalyzed = 0, mediumEmbeddingEligible = 0;
  for (const index of reviewIndices) {
    const cue = mapped[index];
    if (cue.speakerConfidenceStatus === 'MEDIUM_CONFIDENCE' && (cue.speakerId || cue.suggestedSpeakerId)) {
      mediumAnalyzed++;
      if (embeddingPosition.has(index)) mediumEmbeddingEligible++;
    }
    const asr = targetedByIndex.get(index) || {};
    const sourceWords = speechWords.filter(word => word.start < cue.end && word.end > cue.start);
    const sourceTranscript = asr.source?.transcript || sourceWords.map(word => word.word).join('').trim();
    const vocalsTranscript = asr.vocals?.transcript || '';
    const position = embeddingPosition.get(index);
    const sourceMatches = position === undefined ? [] : rankProfileMatches(sourceVectors[position], speakerReferences);
    const vocalsMatches = position === undefined ? [] : rankProfileMatches(vocalsVectors[position], speakerReferences);
    const vadIndex = reviewPosition.get(index);
    const enriched = addHybridSpeakerEvidence(cue, {
      sourceTranscript, vocalsTranscript, sourceMatches, vocalsMatches,
      vadCoverage: { source: sourceVad[vadIndex] || null, vocals: vocalsVad[vadIndex] || null, diarization: temporalSpeakerCoverage(cue, analysis.turns || []) },
    }, { thresholds: threshold });
    mapped[index] = enriched;
    if (enriched.hybridEvidence?.decision === 'conflict') conflictCount++;
    if (['corroborated', 'corroborated_suggestion'].includes(enriched.hybridEvidence?.decision)) corroboratedCount++;
  }
  const hybridReport = {
    targetedAsrCues: targetedIndices.length,
    targetedReasons: targetedReasonCounts,
    targetedTrackRuns: targetedResults.length,
    targetedWordAlignments: targetWordAlignments,
    sourceAndVocalsEmbeddings: embeddingEligible.length,
    vadAnalyzedCues: reviewIndices.length,
    mediumSuggestionsAnalyzed: mediumAnalyzed,
    mediumEmbeddingsEligible: mediumEmbeddingEligible,
    mediumTooShortForEmbedding: mediumAnalyzed - mediumEmbeddingEligible,
    corroborated: corroboratedCount,
    conflictsForReview: conflictCount,
    autoConfirmedByHybrid: 0,
    threshold: { transcript: 0.75, embedding: threshold.embedding, embeddingMargin: threshold.embeddingMargin },
  };
  const guarded = guardAlignedTiming(originalMapping, mapped, { duration });
  let cues = guarded.flatMap((cue, index) => {
    const timingReview = cue.timingReview || alignedSourceCues[index].timingReview;
    const flags = [...sourceQuality[index], ...translationQuality[index].issues, ...(timingReview ? [timingReview.reason] : [])];
    const paired = { ...cue, ...(timingReview ? { timingReview } : {}), sourceText: sourceCues[index].text, text: translated[index].text };
    return splitCueAtSpeakerChanges(paired, analysis.turns || [], exclusiveTurns).map((part, partIndex) => markQualityReview({ ...part, sourceCueId: `source-${sourceOrder[chronological[index].index].index + 1}`, sourcePartIndex: partIndex }, flags));
  }).sort((a, b) => a.start - b.start || a.end - b.end);
  // Optional output from a local ASD engine, explicitly calibrated to this episode.
  const asdPath = file + '.asd.json';
  if (existsSync(asdPath)) {
    if (statSync(asdPath).size > 10000000) throw Error('ASD evidence too large.');
    const evidence = JSON.parse(await readFile(asdPath, 'utf8'));
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) { signal?.throwIfAborted(); hash.update(chunk); }
    if (evidence.mediaSha256 !== hash.digest('hex')) throw Error('ASD evidence belongs to a different video.');
    cues = applyVisualEvidence(cues, evidence, (analysis.speakers || []).map(s => s.speaker_id));
  }
  await atomicText(resolve(workDir, 'subtitle-quality.json'), JSON.stringify({ source: sourceQuality, translation: translationQuality, targetedAsr: targetedResults.filter(item => sourceQuality[item.index]?.length).map(item => ({sourceCueId: `source-${sourceOrder[chronological[item.index].index].index + 1}`, track:item.track, transcript:item.transcript, words:item.words})), cues: cues.filter(c => c.qualityIssues?.length).map(c => ({sourceCueId:c.sourceCueId, issues:c.qualityIssues, timingReview:c.timingReview || null})) }, null, 2), { replace: true });
  // Keep the user-facing translated SRT paired with the original SRT.
  // Splits can change cue counts; overwriting the input would break a retry.
  const alignedSubtitle = resolve(workDir, 'aligned-translated.srt');
  await atomicText(alignedSubtitle, toSrt(cues), { replace: true });
  const report = {
    high: cues.filter(cue => cue.speakerConfidenceStatus === 'HIGH_CONFIDENCE').length,
    medium: cues.filter(cue => cue.speakerConfidenceStatus === 'MEDIUM_CONFIDENCE').length,
    low: cues.filter(cue => cue.speakerConfidenceStatus === 'LOW_CONFIDENCE').length,
    split: cues.filter(cue => cue.translationSplit).length,
    exclusiveDiarization: Boolean(analysis.exclusive_diarization_verified),
    wordTimestamps: speechWords.length,
    thresholds: threshold,
    hybrid: hybridReport,
  };
  const result = { stage: 'needs_review', workDir, sourceAudio, vocalsAudio, backgroundAudio, duration, diarizationDevice: analysis.diarization_device, embeddingDevice: analysis.embedding_device, exclusiveTurns, verifiedEngines, alignmentReport: report, turns: analysis.turns || [], speakers: analysis.speakers || [], cues, sourceSubtitle: originalSubtitle, translatedSubtitle, alignedSubtitle };
  progress(100, `Phân tích xong · ${report.high} câu tự ghép · ${report.medium} câu cần xác nhận · ${report.low} câu cần review`);
  return result;
}

async function checkVoiceCoverage(metrics, profiles, cues) {
  const expected = new Map();
  for (const cue of cues) {
    const profile = profiles[cue.speakerId];
    const item = expected.get(profile.id) || { profile, count: 0 };
    item.count++;
    expected.set(profile.id, item);
  }
  const refs = metrics.speaker_references;
  if (!metrics.voice_clone || !Array.isArray(refs) || refs.length !== expected.size ||
      metrics.cues_in_output !== cues.length || metrics.cues_expected !== cues.length) {
    throw Error('Thiếu câu thoại hoặc mẫu giọng khi tạo track tiếng Việt.');
  }
  for (const ref of refs) {
    const item = expected.get(ref.profile_id);
    const { generation_calls: calls, cache_hits: hits } = ref;
    if (!item || !Number.isInteger(calls) || !Number.isInteger(hits) || calls < 0 || hits < 0 ||
        calls + hits !== item.count ||
        (calls && (!ref.reference_audio_passed_to_model || !ref.reference_text_passed_to_model))) {
      throw Error('Không xác minh được số câu tạo mới và số câu dùng lại cho từng giọng.');
    }
    // Warm exports may have zero model calls. Recheck the same reference identity
    // used by the PCM cache before accepting either a fresh or a cached segment.
    const sha = data => createHash('sha256').update(data).digest('hex');
    if (ref.reference_text_sha256 !== sha(item.profile.referenceText.trim()) ||
        ref.reference_audio_sha256 !== sha(await readFile(item.profile.referenceAudio))) {
      throw Error('Mẫu giọng hoặc transcript đã thay đổi trong lúc tạo âm thanh.');
    }
    expected.delete(ref.profile_id);
  }
}

export async function generateAutomaticDub(file, output, checkpoint, assignments, opts, { signal, progress = () => {}, cacheDir, replace = false, onRenderReady = () => {} } = {}) {
  const exportStartedAt = new Date().toISOString();
  const exportStarted = performance.now();
  if (!checkpoint || !Array.isArray(checkpoint.cues) || !checkpoint.cues.length) throw Error('Không có timeline lồng tiếng đã phân tích.');
  const unresolvedQuality = pendingQuality(checkpoint.cues);
  if (unresolvedQuality.length) throw Error(`Còn ${unresolvedQuality.length} câu cần duyệt chất lượng ASR/dịch/timing.`);
  const speechCues = cuesForVoiceGeneration(checkpoint.cues);
  if (!speechCues.length && !checkpoint.cues.every(cue => cue.groundTruthReviewed === true && cue.groundTruthStatus === 'no_speech')) throw Error('Timeline chưa có câu thoại được xác nhận để tạo giọng.');
  const clone = opts.tts !== 'linh';
  const profiles = {};
  for (const cue of speechCues) {
    if (!cue.speakerId) throw Error(`Câu ${cue.start.toFixed(2)} giây chưa xác định được speaker; chỉnh timeline trước khi lồng tiếng.`);
    const confidenceStatus = cue.speakerConfidenceStatus || ((cue.overlap || (Number(cue.confidence) || 0) < 0.35) ? 'LOW_CONFIDENCE' : (Number(cue.confidence) || 0) >= 0.82 ? 'HIGH_CONFIDENCE' : 'MEDIUM_CONFIDENCE');
    if (!['HIGH_CONFIDENCE', 'MANUALLY_CONFIRMED'].includes(confidenceStatus) && cue.speakerConfirmed !== true) throw Error(`Câu ${cue.start.toFixed(2)} giây có ánh xạ ${confidenceStatus}; hãy xác nhận đề xuất hoặc gán speaker thủ công trước khi lồng tiếng.`);
    if (!clone) continue;
    const profile = assignments[cue.speakerId];
    if (!profile?.id || !profile.referenceAudio || !trimText(profile.referenceText)) throw Error(`Speaker ${cue.speakerId} chưa có voice profile đã duyệt.`);
    profiles[cue.speakerId] = {
      id: profile.id, referenceAudio: profile.referenceAudio, referenceText: profile.referenceText,
      model: checkpoint.speakerModels?.[cue.speakerId] || 'auto',
    };
  }
  const workDir = checkpoint.workDir;
  if (!existsSync(checkpoint.backgroundAudio)) throw Error('Không tìm thấy track nhạc nền đã checkpoint; thử lại tác vụ để phân tích lại.');
  const preservedBackground = resolve(workDir, 'background.wav');
  if (checkpoint.backgroundAudio !== preservedBackground && !existsSync(preservedBackground)) await copyFile(checkpoint.backgroundAudio, preservedBackground);
  checkpoint.backgroundAudio = preservedBackground;
  await mkdir(cacheDir, { recursive: true });
  const manifest = resolve(workDir, 'multispeaker.json'), voiceTrack = resolve(workDir, 'voice.wav'), voiceMetrics = `${voiceTrack}.metrics.json`;
  const temp = `${output}.${randomUUID()}.part.mp4`;
  await writeFile(manifest, JSON.stringify({ duration: checkpoint.duration, cues: speechCues, skippedNoSpeechCues: checkpoint.cues.length - speechCues.length, profiles, cacheDir, metricsPath: voiceMetrics, ttsMode: opts.ttsMode || 'fast' }));
  try {
    const voiceStarted = performance.now();
    progress(5, clone ? 'VoxCPM2 đang tạo giọng theo từng speaker' : 'Đang tạo giọng tổng hợp local (không clone)');
    const voiceOptions = { signal, timeout: 6 * 3600000, progress: p => progress(Math.min(70, 5 + Math.round(p * 0.65)), clone ? 'VoxCPM2 đang tạo lời thoại' : 'Giọng tổng hợp local đang đọc lời thoại') };
    if (clone) await runVoice(manifest, voiceTrack, 'voxcpm2-multi', voiceOptions);
    else await run(dubbingPythonPath(), [resolve(project, 'scripts/create_dub_audio.py'), manifest, voiceTrack, 'linh'], voiceOptions);
    const voiceSynthesisElapsedSeconds = Number(((performance.now() - voiceStarted) / 1000).toFixed(2));
    const verificationStarted = performance.now();
    const voiceMetricsData = JSON.parse(await readFile(voiceMetrics, 'utf8'));
    if (clone && speechCues.length) await checkVoiceCoverage(voiceMetricsData, profiles, speechCues);
    voiceMetricsData.cues_skipped_no_speech = checkpoint.cues.length - speechCues.length;
    // Free GPU memory before Whisper unless warm reuse is explicitly selected.
    if (process.env.STUDIO_VOICE_KEEP_DURING_ASR !== '1') stopVoiceWorker();
    const verificationPath = resolve(workDir, 'post-clone-verification.json');
    if (speechCues.length && process.env.STUDIO_POSTCLONE_VERIFY !== '0') {
      try {
        progress(71, 'Whisper kiểm tra track giọng Việt trước khi ghép video');
        await run(pythonPath(), [resolve(project, 'scripts/verify_dub_track.py'), manifest, voiceTrack, verificationPath, '--model', opts.whisperModel || 'mlx-community/whisper-small-mlx'], { signal, timeout: 6 * 3600000 });
        const verification = JSON.parse(await readFile(verificationPath, 'utf8'));
        voiceMetricsData.post_clone_verification = { total: verification.total, pass: verification.pass, review: verification.review, report: 'post-clone-verification.json', asrCache: verification.asr_cache || null };
        if (process.env.STUDIO_POSTCLONE_STRICT === '1' && verification.review) throw Error(`Post-clone ASR: ${verification.review} câu cần kiểm tra.`);
      } catch (error) {
        if (signal?.aborted || process.env.STUDIO_POSTCLONE_STRICT === '1') throw error;
        voiceMetricsData.post_clone_verification = { status: 'failed', error: String(error.message || error).slice(0, 500) };
        await atomicText(verificationPath, JSON.stringify(voiceMetricsData.post_clone_verification), { replace: true });
      }
    } else voiceMetricsData.post_clone_verification = { status: speechCues.length ? 'disabled' : 'no_speech' };
    await atomicText(voiceMetrics, JSON.stringify(voiceMetricsData, null, 2), { replace: true });
    const renderStarted = performance.now();
    const postCloneVerificationElapsedSeconds = Number(((renderStarted - verificationStarted) / 1000).toFixed(2));
    signal?.throwIfAborted();
    // The remaining stages use FFmpeg only. The caller may release the AI lane.
    const renderHandedOff = onRenderReady() === true;
    progress(75, 'Đang ghép giọng Việt, nhạc nền và video');
    const args = ['-nostdin', '-v', 'error', '-progress', 'pipe:1', '-nostats', '-i', file, '-i', checkpoint.backgroundAudio, '-i', voiceTrack, '-filter_complex', '[1:a]volume=0.82[bg];[2:a]volume=1.08[vi];[bg][vi]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11,alimiter=limit=0.95[aout]', '-map', '0:v:0', '-map', '[aout]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-t', String(checkpoint.duration), '-movflags', '+faststart', '-n', temp];
    await run('ffmpeg', args, { signal, timeout: 6 * 3600000, progress: seconds => progress(Math.min(99, 75 + Math.round(seconds / Math.max(checkpoint.duration, 1) * 24)), 'Đang ghép video') });
    const result = await probe(temp, signal);
    if (!result.video || !result.audio || result.duration <= 0 || Math.abs(result.duration - checkpoint.duration) > 0.25) throw Error('File lồng tiếng không hợp lệ hoặc lệch thời lượng.');
    const muxElapsedSeconds = Number(((performance.now() - renderStarted) / 1000).toFixed(2));
    const fullDecodeStarted = performance.now();
    const fullDecode = process.env.STUDIO_VERIFY_FULL_OUTPUT !== '0';
    if (fullDecode) await run('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-i', temp, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-'], { signal, timeout: 6 * 3600000 });
    checkpoint.benchmark = {
      engine: clone ? 'VoxCPM2 multi-speaker voice cloning' : 'macOS say synthetic voice (not cloned)',
      voice: voiceMetricsData,
      exportStartedAt,
      renderHandedOff,
      voiceSynthesisElapsedSeconds,
      postCloneVerificationElapsedSeconds,
      muxElapsedSeconds,
      fullDecodeElapsedSeconds: fullDecode ? Number(((performance.now() - fullDecodeStarted) / 1000).toFixed(2)) : 0,
      voiceStageElapsedSeconds: Number(((renderStarted - voiceStarted) / 1000).toFixed(2)),
      renderElapsedSeconds: Number(((performance.now() - renderStarted) / 1000).toFixed(2)),
      outputDurationSeconds: result.duration,
      fullDecodeVerified: fullDecode,
      videoStreamCopied: true,
      backgroundAudioPreserved: true,
    };
    signal?.throwIfAborted();
    if (replace) await rename(temp, output); else await link(temp, output);
    checkpoint.benchmark.measuredAt = new Date().toISOString();
    checkpoint.benchmark.exportElapsedSeconds = Number(((performance.now() - exportStarted) / 1000).toFixed(3));
    await unlink(voiceTrack).catch(() => {});
    if (checkpoint.sourceAudio) await unlink(checkpoint.sourceAudio).catch(() => {});
    await rm(resolve(workDir, 'stems'), { recursive: true, force: true });
    progress(100, clone ? 'Đã tạo bản lồng tiếng clone nhiều speaker' : 'Đã tạo video với giọng tổng hợp local (không clone)');
  } finally { await unlink(temp).catch(() => {}); await unlink(manifest).catch(() => {}); }
}

export function cuesForVoiceGeneration(cues) {
  return (Array.isArray(cues) ? cues : []).filter(cue => !(cue.groundTruthReviewed === true && cue.groundTruthStatus === 'no_speech'));
}

export async function previewAutomaticVoice(profile, text, output, { signal, cacheDir } = {}) {
  const phrase = trimText(text);
  if (!profile?.id || !profile.referenceAudio || !trimText(profile.referenceText) || !phrase) throw Error('Thiếu voice profile đã duyệt hoặc câu nghe thử.');
  const folder = dirname(output);
  await mkdir(folder, { recursive: true });
  const manifest = resolve(folder, `${randomUUID()}.json`);
  const duration = 12;
  await writeFile(manifest, JSON.stringify({
    duration,
    cues: [{ start: 0, end: duration, text: phrase, speakerId: profile.id }],
    profiles: { [profile.id]: { id: profile.id, referenceAudio: profile.referenceAudio, referenceText: profile.referenceText } },
    cacheDir,
  }));
  try {
    await runVoice(manifest, output, 'voxcpm2-multi', { signal });
    const metricsPath = `${output}.metrics.json`;
    const verificationPath = `${output}.verification.json`;
    await run(speakerPythonPath(), [resolve(project, 'scripts/speaker_pipeline.py'), 'compare-voices', profile.referenceAudio, output, verificationPath], { signal, timeout: 6 * 3600000 });
    return {
      metrics: JSON.parse(await readFile(metricsPath, 'utf8')),
      verification: JSON.parse(await readFile(verificationPath, 'utf8')),
    };
  } finally {
    await unlink(manifest).catch(() => {});
  }
}

/** Generate and score several reference candidates in one VoxCPM2 worker/model load. */
export async function previewAutomaticVoiceCandidates(candidates, text, { signal, cacheDir } = {}) {
  const phrase = trimText(text);
  if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > 5 || !phrase) throw Error('Chọn từ 1 đến 5 mẫu giọng và nhập câu thử tiếng Việt.');
  for (const candidate of candidates) if (!candidate?.id || !candidate.referenceAudio || !trimText(candidate.referenceText) || !candidate.output) throw Error('Một mẫu ứng viên thiếu audio, transcript hoặc file preview.');

  const folder = dirname(candidates[0].output);
  await mkdir(folder, { recursive: true });
  const token = randomUUID();
  const manifest = resolve(folder, `${token}.json`), batchAudio = resolve(folder, `${token}.batch.wav`);
  const metricsPath = `${batchAudio}.metrics.json`;
  const verificationManifest = resolve(folder, `${token}.verification.json`), verificationOutput = resolve(folder, `${token}.verification-result.json`);
  const transcriptManifest = resolve(folder, `${token}.transcripts.json`), transcriptOutput = resolve(folder, `${token}.transcripts-result.json`);
  const slotSeconds = 12;
  const profiles = Object.fromEntries(candidates.map(candidate => [candidate.id, {
    id: candidate.id, referenceAudio: candidate.referenceAudio, referenceText: trimText(candidate.referenceText),
  }]));
  const cues = candidates.map((candidate, index) => ({
    start: index * slotSeconds, end: (index + 1) * slotSeconds, text: phrase, speakerId: candidate.id,
  }));

  try {
    await writeFile(manifest, JSON.stringify({ duration: candidates.length * slotSeconds, cues, profiles, cacheDir, metricsPath }));
    await runVoice(manifest, batchAudio, 'voxcpm2-multi', { signal });
    stopVoiceWorker();
    for (const [index, candidate] of candidates.entries()) {
      await run('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-ss', String(index * slotSeconds), '-i', batchAudio, '-t', String(slotSeconds), '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', candidate.output], { signal, timeout: 60000 });
    }

    const pairs = candidates.map(candidate => ({ id: candidate.id, reference: candidate.referenceAudio, clone: candidate.output }));
    await writeFile(verificationManifest, JSON.stringify({ pairs }));
    await run(speakerPythonPath(), [resolve(project, 'scripts/speaker_pipeline.py'), 'compare-voices-batch', verificationManifest, verificationOutput], { signal, timeout: 6 * 3600000 });
    const verification = new Map((JSON.parse(await readFile(verificationOutput, 'utf8')).results || []).map(item => [item.id, item]));

    await writeFile(transcriptManifest, JSON.stringify({ items: candidates.map(candidate => ({ candidate_id: candidate.id, candidate_key: candidate.id, path: candidate.output })) }));
    await run(pythonPath(), [resolve(project, 'scripts/transcribe_candidates.py'), transcriptManifest, transcriptOutput, '--model', 'mlx-community/whisper-small-mlx', '--language', 'vi'], { signal, timeout: 6 * 3600000 });
    const transcripts = new Map((JSON.parse(await readFile(transcriptOutput, 'utf8')).results || []).map(item => [item.candidate_key || item.candidate_id, item]));
    const metrics = JSON.parse(await readFile(metricsPath, 'utf8'));
    const results = candidates.map(candidate => {
      const voiceCheck = verification.get(candidate.id) || null;
      const recognized = transcripts.get(candidate.id) || {};
      const referenceAudit = metrics.speaker_references?.find(item => item.profile_id === candidate.id) || null;
      const intelligibility = Math.round(100 * transcriptSimilarity(phrase, recognized.transcript));
      const likeness = Number.isFinite(voiceCheck?.cosine_similarity) ? Math.max(0, Math.min(1, (voiceCheck.cosine_similarity + 1) / 2)) * 100 : null;
      const quality = Math.max(0, Math.min(100, Number(candidate.quality) || 0));
      const score = likeness == null
        ? 0.44 * quality + 0.56 * intelligibility
        : 0.35 * quality + 0.45 * intelligibility + 0.20 * likeness;
      return {
        id: candidate.id, candidateId: candidate.candidateId, output: candidate.output,
        verification: voiceCheck, recognizedText: recognized.transcript || '', intelligibilityPercent: intelligibility,
        referenceQuality: quality, diagnosticScore: Math.round(score * 10) / 10, referenceAudit,
      };
    }).sort((a, b) => b.diagnosticScore - a.diagnosticScore || (Number(b.verification?.cosine_similarity) || -1) - (Number(a.verification?.cosine_similarity) || -1));
    return {
      results, metrics,
      recommendationId: results[0]?.id || null,
      rankingNote: 'Xếp hạng chẩn đoán kết hợp chất lượng mẫu, độ khớp transcript Whisper tiếng Việt và ECAPA. Điểm chưa được hiệu chuẩn; cần nghe mẫu gốc và bản clone để quyết định độ tự nhiên và giống giọng.',
    };
  } finally {
    for (const path of [manifest, batchAudio, metricsPath, verificationManifest, verificationOutput, transcriptManifest, transcriptOutput]) await unlink(path).catch(() => {});
  }
}
