import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  db: { type: 'string', default: resolve(homedir(), 'Downloads/video-downloader/.download-state/studio.sqlite') },
  count: { type: 'string', default: '3' },
  batch: { type: 'string' },
} });
const count = Number(values.count);
if (!Number.isInteger(count) || count < 1 || count > 200) throw Error('Use --count 1 to 200');
const db = new DatabaseSync(resolve(values.db), { readOnly: true });
let jobs;
try {
  jobs = db.prepare(`SELECT id, batch_id, json_extract(checkpoint, '$.benchmark') AS metrics
    FROM studio_jobs WHERE kind='dub-auto' AND status='done' AND (? IS NULL OR batch_id=?)
    ORDER BY updated DESC, rowid DESC LIMIT ?`).all(values.batch ?? null, values.batch ?? null, count);
} finally {
  db.close();
}

const episodes = jobs.reverse().map(job => {
  const b = JSON.parse(job.metrics || '{}') || {};
  const voice = b.voice || {}, qa = voice.post_clone_verification || {};
  return {
    job: job.id, batch: job.batch_id, started: b.exportStartedAt, finished: b.measuredAt,
    seconds: b.exportElapsedSeconds, duration: b.outputDurationSeconds,
    mode: voice.tts_mode, generated: voice.generation_calls, reused: voice.cache_hits,
    voiceSeconds: b.voiceSynthesisElapsedSeconds, mixSeconds: voice.stage_seconds?.mix,
    models: (voice.model_metrics || []).map(m => ({
      name: m.model, rtf: m.synthesis_rtf, loadSeconds: m.load_seconds,
      referenceHits: m.reference_cache_hits, compiled: m.compile_requested,
    })),
    qaSeconds: b.postCloneVerificationElapsedSeconds, qa: qa.status || (qa.total != null ? 'checked' : 'unknown'),
    review: qa.review, qaCache: qa.asrCache, muxSeconds: b.muxElapsedSeconds,
    decodeSeconds: b.fullDecodeElapsedSeconds, fullDecode: b.fullDecodeVerified,
    metalPeakBytes: voice.metal_peak_bytes, processPeakBytes: voice.peak_rss_bytes,
  };
});
const intervals = episodes.map(e => [Date.parse(e.started), Date.parse(e.finished)]).sort((a,b) => a[0]-b[0]);
const complete = intervals.length === count && intervals.every(([a,b]) => b >= a);
let totals = null;
if (complete) {
  let end = intervals[0][0], active = 0, sum = 0;
  for (const [from, to] of intervals) {
    sum += to - from;
    active += Math.max(0, to - Math.max(from, end));
    end = Math.max(end, to);
  }
  const span = end - intervals[0][0];
  totals = { elapsedSeconds: span / 1000, activeSeconds: active / 1000,
    overlapSeconds: (sum - active) / 1000, gapSeconds: (span - active) / 1000 };
}
console.log(JSON.stringify({ requested: count, found: episodes.length, totals, episodes }, null, 2));
