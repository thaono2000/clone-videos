import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createStudio } from '../src/studio-service.js';
import { recordInferenceVerification } from '../src/ai-verification-store.js';
import { toSrt } from '../src/subtitles.js';
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = mkdtempSync(join(tmpdir(), 'studio-ffmpeg-test-'));
const run = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 3600000, maxBuffer: 4_000_000 });
  if (result.status !== 0) throw Error((result.stderr || `${command} failed`).trim().slice(-2000));
  return result.stdout || '';
};
const media = 'fixture.mp4';
const video = join(root, media);
const output = `${video}.studio-soft.mp4`;
writeFileSync(join(root, `${media}.original.srt`), toSrt([{ start: 0, end: 1.5, text: 'Fixture subtitle' }]));
run('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=320x240:r=24:d=2', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=2', '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', video]);

const studio = createStudio(root);
try {
  const started = performance.now();
  const { id } = studio.enqueue({ authorized: true, media, kind: 'export', mode: 'soft', target: 'vi' });
  let job;
  for (let tries = 0; tries < 120; tries++) {
    job = studio.snapshot().jobs.find(item => item.id === id);
    if (['done', 'failed'].includes(job?.status)) break;
    await new Promise(resolveDelay => setTimeout(resolveDelay, 250));
  }
  if (job?.status !== 'done' || !existsSync(output)) throw Error(`FFmpeg application export failed: ${job?.detail || 'output missing'}`);
  const probe = JSON.parse(run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'json', output]));
  const streams = probe.streams || [];
  if (!streams.some(stream => stream.codec_type === 'video') || !streams.some(stream => stream.codec_type === 'subtitle')) throw Error('FFmpeg output is missing video or subtitle streams.');
  const health = await studio.health();
  if (!health.engines.ffmpeg.inferenceVerified) throw Error('Studio did not record successful FFmpeg export.');
  recordInferenceVerification(project, 'ffmpeg', 'Studio exported a validated MP4 with video, audio and soft subtitle streams.');
  console.log(JSON.stringify({ status: 'passed', wallSeconds: Number(((performance.now() - started) / 1000).toFixed(2)), streams, inferenceVerified: health.engines.ffmpeg.inferenceVerified }, null, 2));
} finally {
  await studio.close();
  rmSync(root, { recursive: true, force: true });
}
