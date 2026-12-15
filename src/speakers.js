import { whisperEngine } from './ai-platform.js';
import { createHash } from 'node:crypto';

const overlapSeconds = (a, b) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
const speakerOf = turn => String(turn.speakerId ?? turn.speaker_id ?? turn.speaker ?? '').trim();

// Measure the union of clipped turns, not the sum: duplicated/overlapping
// turns from a single speaker must not inflate temporal confidence.
function coverageBySpeaker(cue, turns) {
  const intervals = new Map();
  for (const turn of turns) {
    const start = Math.max(cue.start, turn.start), end = Math.min(cue.end, turn.end);
    if (end - start <= 0.05) continue;
    const id = speakerOf(turn);
    if (!intervals.has(id)) intervals.set(id, []);
    intervals.get(id).push([start, end]);
  }
  const amounts = new Map();
  for (const [id, spans] of intervals) {
    spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let total = 0, [start, end] = spans[0];
    for (const [nextStart, nextEnd] of spans.slice(1)) {
      if (nextStart <= end) end = Math.max(end, nextEnd);
      else { total += end - start; start = nextStart; end = nextEnd; }
    }
    amounts.set(id, total + end - start);
  }
  return amounts;
}

function normalizedSpeechText(text) {
  return [...String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')];
}

function textSimilarity(left, right) {
  const a = normalizedSpeechText(left), b = normalizedSpeechText(right);
  if (Math.min(a.length, b.length) < 3) return 0;
  if (a.join('') === b.join('')) return 1;
  if (a.join('').includes(b.join('')) || b.join('').includes(a.join(''))) return 0.9;
  if (Math.abs(a.length - b.length) > 6) return 0;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    previous = current;
  }
  return 1 - previous[b.length] / Math.max(a.length, b.length);
}

export function transcriptSimilarity(left, right) {
  const a = normalizedSpeechText(left).join(''), b = normalizedSpeechText(right).join('');
  if (!a || !b || Math.max(a.length, b.length) > 1000) return 0;
  if (a === b) return 1;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    previous = current;
  }
  return Math.max(0, 1 - previous[b.length] / Math.max(a.length, b.length));
}

export function temporalSpeakerCoverage(cue, turns) {
  const duration = Number(cue.end) - Number(cue.start);
  if (!Number.isFinite(duration) || duration <= 0) return {};
  return Object.fromEntries([...coverageBySpeaker(cue, turns)]
    .map(([id, seconds]) => [id, Number(Math.min(1, seconds / duration).toFixed(3))]));
}

const confidentEmbeddingMatch = (matches, thresholds) => {
  const ranked = (matches || []).filter(match => Number.isFinite(match?.score) && match.profileId).sort((a, b) => b.score - a.score);
  const best = ranked[0], margin = best ? (ranked[1] ? best.score - ranked[1].score : 1) : 0;
  return best && best.score >= thresholds.embedding && margin >= thresholds.embeddingMargin
    ? { speakerId: best.profileId, score: best.score, margin }
    : null;
};

export function addHybridSpeakerEvidence(cue, {
  sourceTranscript = '', vocalsTranscript = '', sourceMatches = [], vocalsMatches = [],
  vadCoverage = {},
} = {}, { thresholds = speakerConfidenceThresholds(), transcriptThreshold = 0.75 } = {}) {
  const sourceSimilarity = transcriptSimilarity(cue.sourceText || cue.text, sourceTranscript);
  const vocalsSimilarity = transcriptSimilarity(cue.sourceText || cue.text, vocalsTranscript);
  const transcriptAgreement = sourceTranscript && vocalsTranscript
    ? transcriptSimilarity(sourceTranscript, vocalsTranscript) : null;
  const sourceMatch = confidentEmbeddingMatch(sourceMatches, thresholds);
  const vocalsMatch = confidentEmbeddingMatch(vocalsMatches, thresholds);
  const transcriptConflict = sourceSimilarity >= transcriptThreshold && vocalsSimilarity >= transcriptThreshold &&
    transcriptAgreement !== null && transcriptAgreement < 0.65;
  const embeddingConflict = sourceMatch && vocalsMatch && sourceMatch.speakerId !== vocalsMatch.speakerId;
  const assignedConflict = cue.speakerId && sourceMatch && vocalsMatch &&
    sourceMatch.speakerId === vocalsMatch.speakerId && sourceMatch.speakerId !== cue.speakerId;
  const conflict = Boolean(cue.overlap || transcriptConflict || embeddingConflict || assignedConflict);
  const vocalsVad = Number(vadCoverage?.vocals?.speechCoverage ?? vadCoverage?.vocals);
  const vadSupportsSpeech = Number.isFinite(vocalsVad) ? vocalsVad >= 0.15 : null;
  const suggested = !conflict && !cue.speakerId && sourceMatch && vocalsMatch &&
    sourceMatch.speakerId === vocalsMatch.speakerId &&
    sourceSimilarity >= transcriptThreshold && vocalsSimilarity >= transcriptThreshold && vadSupportsSpeech !== false
    ? sourceMatch.speakerId : null;
  const evidence = {
    sourceTranscriptSimilarity: Number(sourceSimilarity.toFixed(3)),
    vocalsTranscriptSimilarity: Number(vocalsSimilarity.toFixed(3)),
    transcriptAgreement: transcriptAgreement === null ? null : Number(transcriptAgreement.toFixed(3)),
    sourceEmbedding: sourceMatch,
    vocalsEmbedding: vocalsMatch,
    embeddingTracksAgree: Boolean(sourceMatch && vocalsMatch && sourceMatch.speakerId === vocalsMatch.speakerId),
    vadCoverage,
    vadSupportsSpeech,
    conflict,
    decision: conflict ? 'conflict' : suggested ? 'corroborated_suggestion' :
      (sourceSimilarity >= transcriptThreshold && vocalsSimilarity >= transcriptThreshold && sourceMatch && vocalsMatch && vadSupportsSpeech !== false ? 'corroborated' : 'insufficient'),
    autoConfirmed: false,
  };
  if (conflict) return {
    ...cue,
    speakerId: null,
    suggestedSpeakerId: null,
    speakerIds: [...new Set([...(cue.speakerIds || []), cue.speakerId, sourceMatch?.speakerId, vocalsMatch?.speakerId].filter(Boolean))],
    speakerConfirmed: false,
    speakerConfidenceStatus: 'LOW_CONFIDENCE',
    speakerConfidenceReason: 'hybrid_evidence_conflict',
    hybridEvidence: evidence,
  };
  return {
    ...cue,
    ...(suggested ? { suggestedSpeakerId: suggested } : {}),
    speakerConfidenceStatus: cue.speakerConfidenceStatus,
    hybridEvidence: evidence,
  };
}

// Correct bad subtitle offsets only when local ASR text gives a unique match.
export function alignCuesToSpeech(cues, segments, { maxOffset = 12, minimumSimilarity = 0.82 } = {}) {
  const valid = (segments || []).filter(segment => Number.isFinite(segment.start) && Number.isFinite(segment.end) && segment.end > segment.start && String(segment.text || '').trim());
  return cues.map(cue => {
    const sourceText = cue.sourceText ?? cue.text;
    const cueCenter = (cue.start + cue.end) / 2;
    const candidates = valid.map((segment, index) => {
      const similarity = textSimilarity(sourceText, segment.text);
      const normalizedSegment = normalizedSpeechText(segment.text).join('');
      const normalizedCue = normalizedSpeechText(sourceText).join('');
      let start = segment.start, end = segment.end;
      if (normalizedCue.length >= 3 && normalizedSegment.includes(normalizedCue)) {
        const offset = normalizedSegment.indexOf(normalizedCue) / normalizedSegment.length;
        const fraction = normalizedCue.length / normalizedSegment.length;
        start = segment.start + (segment.end - segment.start) * offset;
        end = start + (segment.end - segment.start) * fraction;
      }
      const distance = Math.abs((start + end) / 2 - cueCenter);
      return { segment, index, distance, similarity, start, end, score: similarity - Math.min(distance / maxOffset, 1) * 0.04 };
    }).filter(candidate => candidate.distance <= maxOffset && candidate.similarity >= minimumSimilarity)
      .sort((a, b) => b.score - a.score || a.distance - b.distance);
    const best = candidates[0], next = candidates[1];
    if (!best || (next && best.score - next.score < 0.04 && Math.abs(best.distance - next.distance) < 0.75)) return cue;
    const normalizedSegment = normalizedSpeechText(best.segment.text).join('');
    const normalizedCue = normalizedSpeechText(sourceText).join('');
    return {
      ...cue,
      start: best.start,
      end: best.end,
      alignment: { method: whisperEngine, score: Number(best.similarity.toFixed(3)), segmentIndex: best.index, originalStart: cue.start, originalEnd: cue.end },
    };
  });
}

export function alignCuesToWords(cues, segments, { maxOffset = 12, minimumSimilarity = 0.76, ambiguityMargin = 0.035 } = {}) {
  const segmentList = Array.isArray(segments) ? segments : Array.isArray(segments?.segments) ? segments.segments : [];
  const flattened = Array.isArray(segments?.words) && segments.words.length
    ? segments.words
    : segmentList.flatMap(segment => segment.words || []);
  const words = flattened.filter(word => Number.isFinite(word.start) && Number.isFinite(word.end) && word.end > word.start && String(word.word || '').trim()).sort((a, b) => a.start - b.start || a.end - b.end);
  if (!words.length) return alignCuesToSpeech(cues, segmentList);
  let previousAlignedEnd = -Infinity, previousOriginalEnd = -Infinity;
  const aligned = cues.map(cue => {
    const sourceText = cue.sourceText ?? cue.text;
    const target = normalizedSpeechText(sourceText).join('');
    const overlapsPreviousCaption = cue.start < previousOriginalEnd;
    previousOriginalEnd = Math.max(previousOriginalEnd, cue.end);
    if (target.length < 3) return cue;
    const center = (cue.start + cue.end) / 2;
    const candidates = [];
    for (let start = 0; start < words.length; start++) {
      let text = '';
      for (let end = start; end < words.length && end < start + 20; end++) {
        text += normalizedSpeechText(words[end].word).join('');
        if (text.length > target.length * 1.8 + 5) break;
        if (text.length < Math.max(3, target.length * 0.45)) continue;
        const first = words[start], last = words[end];
        if (last.end <= first.start) continue;
        const distance = Math.abs((first.start + last.end) / 2 - center);
        if (distance > maxOffset) continue;
        if (!overlapsPreviousCaption && first.start < previousAlignedEnd - 0.08) continue;
        const similarity = textSimilarity(sourceText, text);
        if (similarity < minimumSimilarity) continue;
        candidates.push({ start, end, first, last, distance, similarity, score: similarity - Math.min(distance / maxOffset, 1) * 0.04 });
      }
    }
    candidates.sort((a, b) => b.score - a.score || a.distance - b.distance);
    const best = candidates[0], next = candidates[1];
    if (!best || (next && best.score - next.score < ambiguityMargin && Math.abs(best.distance - next.distance) < 0.45)) return cue;
    previousAlignedEnd = Math.max(previousAlignedEnd, best.last.end);
    const matchedWords = words.slice(best.start, best.end + 1).map(word => ({ word: word.word, start: word.start, end: word.end, probability: word.probability ?? null }));
    return {
      ...cue,
      start: best.first.start,
      end: best.last.end,
      alignment: {
        method: whisperEngine + '-word', level: 'word', score: Number(best.similarity.toFixed(3)),
        originalStart: cue.start, originalEnd: cue.end, wordStartIndex: best.start, wordEndIndex: best.end,
        matchedWords,
      },
    };
  });
  const anchors = aligned.map((cue, index) => cue.alignment?.level === 'word' ? ({ index, delta: cue.start - cue.alignment.originalStart, center: (cue.alignment.originalStart + cue.alignment.originalEnd) / 2 }) : null).filter(Boolean);
  return aligned.map((cue, index) => {
    if (cue.alignment || !Number.isFinite(cue.start) || !Number.isFinite(cue.end)) return cue;
    const center = (cue.start + cue.end) / 2;
    const before = [...anchors].reverse().find(anchor => anchor.index < index);
    const after = anchors.find(anchor => anchor.index > index);
    if (!before || !after || Math.abs(center - before.center) > 8 || Math.abs(after.center - center) > 8 || Math.abs(before.delta - after.delta) > 1.5) return cue;
    const delta = (before.delta + after.delta) / 2;
    return { ...cue, start: cue.start + delta, end: cue.end + delta, alignment: { method: whisperEngine + '-neighbor-offset', level: 'neighbor-offset', score: 0.72, delta: Number(delta.toFixed(3)), beforeCueIndex: before.index, afterCueIndex: after.index, originalStart: cue.start, originalEnd: cue.end } };
  });
}

export function speakerConfidenceThresholds(environment = process.env) {
  const read = (name, fallback) => {
    const raw = environment[name];
    if (raw == null || String(raw).trim() === '') return fallback;
    const value = Number(raw);
    return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback;
  };
  const high = read('STUDIO_SPEAKER_HIGH_THRESHOLD', 0.82);
  return { high, medium: Math.min(high, read('STUDIO_SPEAKER_MEDIUM_THRESHOLD', 0.35)), embedding: read('STUDIO_SPEAKER_EMBEDDING_THRESHOLD', 0.70), embeddingMargin: read('STUDIO_SPEAKER_EMBEDDING_MARGIN', 0.12) };
}

export function applySpeakerEmbeddingEvidence(cue, matches, { thresholds = speakerConfidenceThresholds() } = {}) {
  const ranked = (matches || []).filter(match => Number.isFinite(match?.score) && match.profileId).sort((a, b) => b.score - a.score);
  const best = ranked[0], next = ranked[1];
  const margin = best && next ? best.score - next.score : best ? 1 : 0;
  const evidence = { method: 'speaker-embedding', score: best ? Number(best.score.toFixed(3)) : null, margin: Number(margin.toFixed(3)), ranked: ranked.slice(0, 3) };
  if (!best || best.score < thresholds.embedding || margin < thresholds.embeddingMargin) return { ...cue, speakerEmbeddingEvidence: evidence };
  if (cue.overlap) return { ...cue, suggestedSpeakerId: best.profileId, speakerEmbeddingEvidence: evidence, speakerConfidenceStatus: 'LOW_CONFIDENCE', speakerConfidenceReason: 'overlapping_speech_requires_review' };
  if (cue.speakerId && cue.speakerId !== best.profileId) {
    if (cue.speakerConfidenceStatus === 'HIGH_CONFIDENCE') return { ...cue, speakerId: null, suggestedSpeakerId: null, speakerConfidenceStatus: 'LOW_CONFIDENCE', speakerConfidenceReason: 'temporal_embedding_conflict', speakerEmbeddingEvidence: evidence };
    return { ...cue, speakerId: null, suggestedSpeakerId: best.profileId, speakerConfidenceStatus: 'LOW_CONFIDENCE', speakerConfidenceReason: 'temporal_embedding_conflict', speakerEmbeddingEvidence: evidence };
  }
  const temporal = Number(cue.confidence) || 0;
  const combined = cue.speakerId ? 0.7 * temporal + 0.3 * best.score : best.score;
  const status = cue.speakerId && combined >= thresholds.high && cue.speakerConfidenceStatus !== 'LOW_CONFIDENCE' ? 'HIGH_CONFIDENCE' : 'MEDIUM_CONFIDENCE';
  return {
    ...cue,
    speakerId: best.profileId,
    suggestedSpeakerId: best.profileId,
    confidence: Number(combined.toFixed(3)),
    speakerConfidenceStatus: status,
    speakerConfidenceReason: cue.speakerId ? 'temporal_and_embedding_agree' : 'embedding_suggestion_requires_confirmation',
    speakerEvidence: cue.speakerEvidence || { method: 'speaker-embedding', score: Number(best.score.toFixed(3)) },
    speakerEmbeddingEvidence: evidence,
  };
}

function partitionText(text, weights) {
  const value = String(text || '');
  if (weights.length < 2) return [value];
  const total = weights.reduce((sum, weight) => sum + weight, 0) || weights.length;
  const parts = [];
  let previous = 0, accumulated = 0;
  for (let index = 0; index < weights.length - 1; index++) {
    accumulated += weights[index] || 1;
    const target = Math.round(value.length * accumulated / total);
    let boundary = target;
    if (target > previous && target < value.length) {
      const candidates = [];
      for (let position = previous + 1; position < value.length; position++) {
        if (/[\s\p{P}]/u.test(value[position - 1])) candidates.push(position);
      }
      if (candidates.length) boundary = candidates.sort((a, b) => Math.abs(a - target) - Math.abs(b - target))[0];
    }
    boundary = Math.max(previous + 1, Math.min(value.length - 1, boundary));
    parts.push(value.slice(previous, boundary));
    previous = boundary;
  }
  parts.push(value.slice(previous));
  return parts;
}

export function splitCueAtSpeakerChanges(cue, turns, exclusiveTurns, { thresholds = speakerConfidenceThresholds(), minimumWordsPerPart = 2, minimumCoverage = 0.8 } = {}) {
  const words = cue.alignment?.matchedWords || [];
  if (words.length < minimumWordsPerPart * 2 || !exclusiveTurns?.length) return [cue];
  const overlapSpans = [];
  for (let i = 0; i < turns.length; i++) for (let j = i + 1; j < turns.length; j++) {
    if (speakerOf(turns[i]) === speakerOf(turns[j])) continue;
    const start = Math.max(turns[i].start, turns[j].start), end = Math.min(turns[i].end, turns[j].end);
    if (end - start > 0.05) overlapSpans.push({ start, end });
  }
  const assigned = words.map(word => {
    const candidates = exclusiveTurns.map(turn => ({ turn, seconds: overlapSeconds(word, turn), speakerId: speakerOf(turn) }))
      .filter(candidate => candidate.seconds > 0.03).sort((a, b) => b.seconds - a.seconds);
    const hasOverlap = overlapSpans.some(span => overlapSeconds(word, span) > 0.05);
    const best = candidates[0];
    return { word, speakerId: !hasOverlap && best && best.seconds / (word.end - word.start) >= 0.55 ? best.speakerId : null };
  });
  const covered = assigned.filter(item => item.speakerId).reduce((sum, item) => sum + item.word.end - item.word.start, 0);
  const total = assigned.reduce((sum, item) => sum + item.word.end - item.word.start, 0);
  if (!total || covered / total < minimumCoverage) return [cue];
  const runs = [];
  for (const item of assigned) {
    if (!item.speakerId) return [cue];
    const previous = runs[runs.length - 1];
    if (previous?.speakerId === item.speakerId) previous.words.push(item.word);
    else runs.push({ speakerId: item.speakerId, words: [item.word] });
  }
  if (runs.length < 2 || runs.some(run => run.words.length < minimumWordsPerPart)) return [cue];
  const speakers = new Set(runs.map(run => run.speakerId));
  if (speakers.size < 2) return [cue];
  const weights = runs.map(run => run.words.reduce((sum, word) => sum + normalizedSpeechText(word.word).join('').length, 0) || run.words.length);
  const sourceParts = partitionText(cue.sourceText || '', weights).map(part => part.trim());
  const translatedParts = partitionText(cue.text || '', weights).map(part => part.trim());
  if ([...sourceParts, ...translatedParts].some(part => !part)) return [cue];
  return runs.map((run, index) => {
    const speech = run.words.reduce((sum, word) => sum + word.end - word.start, 0);
    const confidence = speech / Math.max(0.01, run.words[run.words.length - 1].end - run.words[0].start);
    return {
      ...cue,
      start: run.words[0].start,
      end: run.words[run.words.length - 1].end,
      sourceText: sourceParts[index],
      text: translatedParts[index],
      speakerId: run.speakerId,
      suggestedSpeakerId: run.speakerId,
      speakerIds: [run.speakerId],
      speakerConfirmed: false,
      speakerConfidenceStatus: 'MEDIUM_CONFIDENCE',
      speakerConfidenceReason: 'split_at_word_level_speaker_change_requires_review',
      confidence: Number(confidence.toFixed(3)),
      overlap: false,
      translationSplit: true,
      sourceTextOriginal: cue.sourceText || '',
      textOriginal: cue.text || '',
    };
  });
}

// Diarization labels are local to a video. Cross-video identity is only a suggestion.
export function mapCuesToSpeakers(cues, turns, { exclusiveTurns = [], thresholds = speakerConfidenceThresholds() } = {}) {
  const validTurns = turns.filter(t => speakerOf(t) && Number.isFinite(t.start) && Number.isFinite(t.end) && t.end > t.start);
  const validExclusive = exclusiveTurns.filter(t => speakerOf(t) && Number.isFinite(t.start) && Number.isFinite(t.end) && t.end > t.start);
  return cues.map(cue => {
    const duration = cue.end - cue.start;
    const amounts = coverageBySpeaker(cue, validTurns);
    const exclusiveAmounts = coverageBySpeaker(cue, validExclusive.length ? validExclusive : validTurns);
    const active = validTurns.filter(turn => overlapSeconds(cue, turn) > 0.05)
      .map(turn => ({ turn: { start: Math.max(cue.start, turn.start), end: Math.min(cue.end, turn.end) }, speakerId: speakerOf(turn) }));
    const speakerIds = [...amounts].sort((a, b) => b[1] - a[1]).map(([speakerId]) => speakerId);
    let overlap = false;
    for (let i = 0; i < active.length && !overlap; i++) {
      for (let j = i + 1; j < active.length; j++) {
        if (active[i].speakerId !== active[j].speakerId && overlapSeconds(active[i].turn, active[j].turn) > 0.05) {
          overlap = true;
          break;
        }
      }
    }
    const ranked = [...exclusiveAmounts].sort((a, b) => b[1] - a[1]);
    const primaryId = ranked[0]?.[0] || speakerIds[0] || null;
    const covered = Math.min(duration, exclusiveAmounts.get(primaryId) || amounts.get(primaryId) || 0);
    let confidence = duration > 0 ? covered / duration : 0;
    const totalVoice = [...amounts.values()].reduce((sum, value) => sum + value, 0);
    const runnerUp = Math.max(0, ...[...amounts, ...exclusiveAmounts].filter(([id]) => id !== primaryId).map(([, seconds]) => seconds));
    const primaryTotal = ranked[0]?.[1] || covered;
    const dominant = !primaryId || runnerUp === 0 || (primaryTotal / Math.max(primaryTotal + runnerUp, 0.001) >= 0.68 && primaryTotal / Math.max(runnerUp, 0.001) >= 1.8);
    // Short timing drift can make one caption overlap two adjacent turns.
    // Keep it only when one non-overlapping diarized voice clearly dominates.
    let suggestedSpeakerId = !overlap && dominant && confidence >= thresholds.medium ? primaryId : null;
    let assignmentEvidence = suggestedSpeakerId ? { method: validExclusive.length ? 'exclusive-diarization-overlap' : 'diarization-overlap', score: Number(confidence.toFixed(3)) } : null;
    let reason = overlap ? 'overlapping_speech' : speakerIds.length > 1 && !dominant ? 'speaker_change_or_ambiguous' : !primaryId ? 'no_diarized_speech' : confidence < thresholds.medium ? 'low_temporal_coverage' : '';
    let assignedIds = overlap ? speakerIds : (suggestedSpeakerId ? [suggestedSpeakerId] : speakerIds);
    if (!suggestedSpeakerId && !overlap && primaryId && (speakerIds.length === 1 || !amounts.size)) {
      const startEdge = validTurns.find(turn => speakerOf(turn) === primaryId && turn.start <= cue.start + 0.1 && turn.end >= cue.start);
      const endEdge = validTurns.find(turn => speakerOf(turn) === primaryId && turn.start <= cue.end && turn.end >= cue.end - 0.1);
      if (startEdge && endEdge) {
        suggestedSpeakerId = primaryId;
        assignedIds = [suggestedSpeakerId];
        confidence = Math.max(confidence, thresholds.medium);
        assignmentEvidence = { method: 'same-speaker-edge-turns', score: Number(confidence.toFixed(3)) };
        reason = 'speaker_confirmed_at_both_edges';
      }
    }
    if (!suggestedSpeakerId && !overlap && speakerIds.length === 0) {
      const before = validTurns.filter(turn => turn.end <= cue.start).sort((a, b) => b.end - a.end)[0];
      const after = validTurns.filter(turn => turn.start >= cue.end).sort((a, b) => a.start - b.start)[0];
      const beforeGap = before ? cue.start - before.end : Infinity;
      const afterGap = after ? after.start - cue.end : Infinity;
      if (before && after && speakerOf(before) === speakerOf(after) && beforeGap <= 10 && afterGap <= 10) {
        suggestedSpeakerId = speakerOf(before);
        assignedIds = [suggestedSpeakerId];
        confidence = Math.max(0, 0.65 - (beforeGap + afterGap) / 40);
        assignmentEvidence = { method: 'bracketed-turns', score: Number(confidence.toFixed(3)), beforeGap: Number(beforeGap.toFixed(2)), afterGap: Number(afterGap.toFixed(2)) };
        reason = 'same_speaker_brackets_caption';
      } else {
        const nearest = validTurns.map(turn => ({ turn, gap: Math.max(0, turn.start - cue.end, cue.start - turn.end) })).sort((a, b) => a.gap - b.gap);
        if (nearest[0]?.gap <= 0.9 && (nearest[1]?.gap ?? Infinity) - nearest[0].gap >= 0.25) {
          suggestedSpeakerId = speakerOf(nearest[0].turn);
          assignedIds = [suggestedSpeakerId];
          confidence = Math.max(0, 0.60 - nearest[0].gap * 0.25);
          assignmentEvidence = { method: 'nearest-turn', score: Number(confidence.toFixed(3)), gap: Number(nearest[0].gap.toFixed(2)) };
          reason = 'nearest_speech_turn';
        }
      }
    }
    const status = overlap || !suggestedSpeakerId ? 'LOW_CONFIDENCE' : confidence >= thresholds.high && cue.alignment?.level !== 'neighbor-offset' && ['diarization-overlap', 'exclusive-diarization-overlap'].includes(assignmentEvidence?.method) ? 'HIGH_CONFIDENCE' : 'MEDIUM_CONFIDENCE';
    return {
      ...cue,
      speakerId: suggestedSpeakerId,
      suggestedSpeakerId,
      speakerIds: assignedIds,
      overlap,
      confidence: Number(confidence.toFixed(3)),
      speakerConfidenceStatus: status,
      speakerConfidenceReason: reason || (status === 'HIGH_CONFIDENCE' ? 'clear_non_overlapping_temporal_match' : 'confirm_suggested_speaker'),
      speakerEvidence: assignmentEvidence,
    };
  });
}

// Never attach word-alignment metadata to the original timestamps. Conflicting
// high-confidence assignments are evidence for review, not a reason to guess.
export function chooseAlignedSpeakerCue(original, aligned) {
  if (!aligned.alignment) return original;
  if (original.speakerConfidenceStatus !== 'HIGH_CONFIDENCE') return aligned;
  if (aligned.alignment.level === 'neighbor-offset') return original;
  if (aligned.speakerId && original.speakerId && aligned.speakerId !== original.speakerId) {
    return {
      ...aligned,
      speakerId: null,
      suggestedSpeakerId: null,
      speakerIds: [...new Set([...(original.speakerIds || []), ...(aligned.speakerIds || []), original.speakerId, aligned.speakerId])],
      speakerConfirmed: false,
      speakerConfidenceStatus: 'LOW_CONFIDENCE',
      speakerConfidenceReason: 'original_aligned_speaker_conflict',
      originalSpeakerId: original.speakerId,
      alignedSpeakerId: aligned.speakerId,
    };
  }
  return aligned;
}

export function cosineSimilarity(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length === 0 || left.length !== right.length) return null;
  let dot = 0, normLeft = 0, normRight = 0;
  for (let i = 0; i < left.length; i++) {
    const a = Number(left[i]), b = Number(right[i]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    dot += a * b;
    normLeft += a * a;
    normRight += b * b;
  }
  if (!normLeft || !normRight) return null;
  return dot / Math.sqrt(normLeft * normRight);
}

export function rankProfileMatches(embedding, profiles) {
  return profiles.map(profile => {
    let candidate = profile.embedding;
    if (typeof candidate === 'string') {
      try { candidate = JSON.parse(candidate); } catch { candidate = null; }
    }
    return { profileId: profile.id, label: profile.label || '', score: cosineSimilarity(embedding, candidate) };
  }).filter(match => match.score !== null).sort((a, b) => b.score - a.score);
}

export function rankSeriesProfileCentroids(embedding, profiles, { minimumQuality = 50 } = {}) {
  const groups = new Map();
  for (const profile of profiles || []) {
    const name = String(profile.character_name || profile.characterName || '').trim();
    const key = name.normalize('NFKC').toLocaleLowerCase();
    if (!key || (Number(profile.quality) || 0) < minimumQuality) continue;
    let vector = profile.embedding;
    if (typeof vector === 'string') { try { vector = JSON.parse(vector); } catch { vector = null; } }
    if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite)) continue;
    if (!groups.has(key)) groups.set(key, { characterName: name, members: [] });
    groups.get(key).members.push({ id: profile.id, embedding: vector });
  }
  const output = [];
  for (const group of groups.values()) {
    if (group.members.length < 2) continue;
    const dimension = group.members[0].embedding.length;
    const members = group.members.filter(member => member.embedding.length === dimension);
    if (members.length < 2) continue;
    const centroid = Array.from({ length: dimension }, (_, index) => members.reduce((sum, member) => sum + member.embedding[index], 0) / members.length);
    const score = cosineSimilarity(embedding, centroid);
    if (!Number.isFinite(score)) continue;
    const nearest = rankProfileMatches(centroid, members)[0];
    if (nearest) output.push({ characterName: group.characterName, score, profileId: nearest.profileId, sampleCount: members.length, profileIds: members.map(member => member.id) });
  }
  return output.sort((a, b) => b.score - a.score);
}

export function confidentProfileMatch(matches, minimumScore = 0.82, minimumMargin = 0.12) {
  const ranked = (matches || []).filter(match => Number.isFinite(match?.score) && match.profileId).sort((a, b) => b.score - a.score);
  const best = ranked[0];
  if (!best || best.score < minimumScore || (ranked[1] && best.score - ranked[1].score < minimumMargin)) return null;
  return best;
}

export function referenceQuality({ duration, speechSeconds, rms, clippedFraction = 0, overlapSeconds: overlap = 0 }) {
  const d = Number(duration), speech = Number(speechSeconds), level = Number(rms), clipped = Number(clippedFraction), overlaps = Number(overlap);
  if (![d, speech, level, clipped, overlaps].every(Number.isFinite) || d <= 0) throw Error('Thông số mẫu giọng không hợp lệ.');
  const speechRatio = Math.max(0, Math.min(1, speech / d));
  const durationScore = Math.max(0, 1 - Math.abs(d - 10) / 10);
  const clippingScore = Math.max(0, 1 - Math.min(1, clipped * 100));
  const overlapScore = Math.max(0, 1 - Math.min(1, overlaps / d));
  const levelScore = level < 0.001 ? 0 : Math.max(0, 1 - Math.abs(Math.log10(level / 0.03)) / 2);
  const score = Math.round(100 * (0.3 * durationScore + 0.3 * speechRatio + 0.2 * clippingScore + 0.1 * overlapScore + 0.1 * levelScore));
  const issues = [];
  if (d < 5 || d > 15) issues.push('duration');
  if (speech < 5 || speechRatio < 0.65) issues.push('too_little_speech');
  if (clipped > 0.001) issues.push('clipping');
  if (overlaps > 0.05) issues.push('overlap');
  if (level < 0.001) issues.push('too_quiet');
  return { score, issues };
}

export function referenceTranscriptIssues(text) {
  const value = String(text || '').trim();
  const han = (value.match(/\p{Script=Han}/gu) || []).length;
  const cjk = (value.match(/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu) || []).length;
  const words = (value.match(/[\p{L}\p{N}]+/gu) || []).length;
  return (han + cjk >= 8 || (!han && !cjk && words >= 4)) ? [] : ['transcript_too_short'];
}

export function segmentCacheKey({ profileId, text, model = 'mlx-community/VoxCPM2-4bit' }) {
  if (!profileId || !String(text || '').trim()) throw Error('Thiếu profile hoặc nội dung câu thoại.');
  return createHash('sha256').update(`${model}\0${profileId}\0${String(text).trim()}`).digest('hex');
}
