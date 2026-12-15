import { separateAudio } from '../src/studio-engine.js';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { recordInferenceVerification } from '../src/ai-verification-store.js';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const python = resolve(project, '.dubbing-venv/bin/python');
if (!existsSync(python)) throw Error('Cài Demucs trước bằng npm run setup:dubbing.');
const root = mkdtempSync(join(tmpdir(), 'studio-demucs-test-'));
const run = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 3600000, maxBuffer: 4_000_000 });
  if (result.status !== 0) throw Error((result.stderr || `${command} failed`).trim().slice(-2000));
  return result.stdout || '';
};
try {
  const input = join(root, 'synthetic.wav'), out = join(root, 'stems');
  run('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=10', '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=44100:duration=10', '-filter_complex', '[0:a][1:a]amix=inputs=2:duration=longest', '-ac', '2', '-c:a', 'pcm_s16le', input]);
  const started = performance.now();
  const device = await separateAudio(input, out);
  const elapsed = Number(((performance.now() - started) / 1000).toFixed(2));
  const vocals = join(out, 'htdemucs', 'synthetic', 'vocals.wav');
  const background = join(out, 'htdemucs', 'synthetic', 'no_vocals.wav');
  const duration = path => Number(run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', path]).trim());
  if (!existsSync(vocals) || !existsSync(background) || Math.abs(duration(vocals) - 10) > 0.5 || Math.abs(duration(background) - 10) > 0.5) throw Error('Demucs did not create full-duration vocals and background tracks.');
  recordInferenceVerification(project, 'demucs', `htdemucs produced validated vocals/background stems on a synthetic ${device.toUpperCase()} fixture.`);
  console.log(JSON.stringify({ status: 'passed', inputSeconds: 10, processingSeconds: elapsed, device, vocalsSeconds: duration(vocals), backgroundSeconds: duration(background), data: 'locally synthesized tones; no speaker sample' }, null, 2));
} finally { rmSync(root, { recursive: true, force: true }); }
