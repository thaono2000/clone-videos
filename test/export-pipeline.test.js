import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateAutomaticDub } from '../src/auto-dub.js';
import { stopVoiceWorker } from '../src/voice-worker.js';

function temporaryFolder(t) {
  const root = mkdtempSync(join(tmpdir(), 'studio-export-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('warm PCM export respects strict QA, retries and fully decodes an MP4 without changing input', { timeout: 30000 }, async t => {
  const root = temporaryFolder(t);
  const python = process.env.TEST_PYTHON || 'python3';
  const flags = {
    STUDIO_PYTHON: python, STUDIO_VOICE_PYTHON: python, STUDIO_PERSISTENT_VOICE: '1',
    STUDIO_POSTCLONE_STRICT: '1', STUDIO_POSTCLONE_VERIFY: '1', STUDIO_VERIFY_FULL_OUTPUT: '1',
    STUDIO_VOXCPM_COMPILE: '0', STUDIO_VERIFY_ASR_CACHE: '0', STUDIO_VOICE_KEEP_DURING_ASR: '0',
  };
  const saved = Object.keys(flags).map(key => [key, process.env[key]]);
  Object.assign(process.env, flags);
  t.after(() => {
    stopVoiceWorker();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const source = join(root, 'source.mp4'), output = join(root, 'result.mp4');
  const background = join(root, 'background.wav');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=10',
    '-t', '1', '-c:v', 'libx264', source]);
  const before = readFileSync(source);
  execFileSync(python, ['-c', `
from pathlib import Path
import sys
sys.path.insert(0, 'scripts')
from benchmark_audio_pipeline import tone
from create_dub_audio import cache_key, model_config, file_hash
root = Path(sys.argv[1])
tone(root / 'background.wav', 1, 100)
tone(root / 'ref.wav', 1, 300)
key = cache_key('test', 'tone', file_hash(root / 'ref.wav'), 'tone', model=model_config({})['model'], inference_timesteps=5)
tone(root / ('test-' + key + '.wav'), .3, 400)
`, root]);
  const profiles = { speaker: { id: 'test', referenceAudio: join(root, 'ref.wav'), referenceText: 'tone' } };
  // A sub-500 ms fixture must always be flagged for review, even with a cache hit.
  const cp = { workDir: root, duration: 1, backgroundAudio: background, cues: [
    { speakerId: 'speaker', speakerConfirmed: true, text: 'tone', start: 0, end: .4 },
  ] };
  let handoffs = 0;
  const run = () => generateAutomaticDub(source, output, cp, profiles, { tts: 'voxcpm2' },
    { cacheDir: root, onRenderReady() { handoffs++; return true; } });
  await assert.rejects(run(), /Post-clone ASR: 1/);
  assert.equal(handoffs, 0);
  assert.equal(existsSync(output), false);
  process.env.STUDIO_POSTCLONE_STRICT = '0';
  await run();
  assert.equal(handoffs, 1);
  assert.equal(cp.benchmark.voice.cache_hits, 1);
  assert.equal(cp.benchmark.voice.generation_calls, 0);
  assert.equal(cp.benchmark.voice.speaker_references[0].reference_audio_passed_to_model, false);
  assert.equal(cp.benchmark.voice.post_clone_verification.review, 1);
  assert.equal(cp.benchmark.fullDecodeVerified, true);
  assert.equal(cp.benchmark.renderHandedOff, true);
  assert.ok(cp.benchmark.exportElapsedSeconds > 0);
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-of', 'json', '-show_streams', output]));
  assert.deepEqual(probe.streams.map(s => s.codec_name), ['h264', 'aac']);
  assert.deepEqual(readFileSync(source), before);
});

test('timing report counts overlapping renders once and never reports a partial batch as complete', t => {
  const path = join(temporaryFolder(t), 'test.sqlite');
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE studio_jobs (id, batch_id, kind, status, updated, checkpoint)');
  const insert = db.prepare("INSERT INTO studio_jobs VALUES (?, 'a', 'dub-auto', 'done', ?, ?)");
  for (const [from, to] of [[0, 10], [8, 15], [19, 25]]) {
    insert.run(from, to, JSON.stringify({
      benchmark: { exportStartedAt: new Date(from * 1000), measuredAt: new Date(to * 1000) },
      cues: [{ text: 'private text' }],
    }));
  }
  db.close();
  const report = n => execFileSync(process.execPath, ['scripts/export-timings.mjs', '--db', path,
    '--count', String(n), '--batch', 'a'], { encoding: 'utf8' });
  const data = report(3);
  assert.equal(data.includes('private text'), false);
  assert.deepEqual(JSON.parse(data).totals, {
    elapsedSeconds: 25, activeSeconds: 21, overlapSeconds: 2, gapSeconds: 4,
  });
  assert.equal(JSON.parse(report(4)).totals, null);
});
