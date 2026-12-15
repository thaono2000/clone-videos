import { linux, whisperEngine } from '../src/ai-platform.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createStudio } from '../src/studio-service.js';
import { parseSrt } from '../src/subtitles.js';
import { recordInferenceVerification } from '../src/ai-verification-store.js';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = mkdtempSync(join(tmpdir(), 'studio-speech-test-'));
const requireCommand = (command, args, options = {}) => {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 3600000, maxBuffer: 4_000_000, ...options });
  if (result.status !== 0) throw Error((result.stderr || `${command} failed`).trim().slice(-2000));
  return result.stdout || '';
};
function monitorProcess(commandFragment) {
  const stats = { samples: 0, peakCpuPercent: 0, peakRssMiB: 0 };
  const sample = () => {
    const listing = spawnSync('ps', ['-Ao', 'pid,%cpu,rss,command'], { encoding: 'utf8', timeout: 5000 });
    if (listing.status !== 0) return;
    for (const line of listing.stdout.split('\n').slice(1)) {
      const match = line.trim().match(/^\d+\s+([\d.]+)\s+(\d+)\s+(.+)$/);
      if (!match || !match[3].includes(commandFragment)) continue;
      stats.samples++;
      stats.peakCpuPercent = Math.max(stats.peakCpuPercent, Number(match[1]) || 0);
      stats.peakRssMiB = Math.max(stats.peakRssMiB, Number(match[2]) / 1024 || 0);
    }
  };
  sample();
  const timer = setInterval(sample, 500);
  return () => {
    clearInterval(timer);
    sample();
    return stats.samples ? {
      peakSampledCpuPercent: Number(stats.peakCpuPercent.toFixed(1)),
      peakSampledRssMiB: Number(stats.peakRssMiB.toFixed(1)),
      sampleCount: stats.samples,
    } : { note: 'Worker process was shorter than the sampling interval.' };
  };
}

let studio, stopAsrMonitor;
try {
  if (!linux && (process.platform !== 'darwin' || process.arch !== 'arm64')) throw Error('MLX Whisper verification requires macOS Apple Silicon.');
  const referenceAiff = join(root, 'reference.aiff');
  const referenceWav = join(root, 'reference.wav');
  const media = 'synthetic-speech.mp4';
  const video = join(root, media);
  const text = linux ? 'Hello and welcome to our video studio. This is a test of local speech recognition on this computer. Thank you for listening.' : '你好，我叫艾迪。今天我们一起测试本地语音识别。请在开始之前确认字幕完整，视频原声不会被覆盖。';
  const voice = 'Eddy (Chinese (China mainland))';
  if (linux) requireCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', "flite=text='" + text + "':voice=slt", referenceAiff]);
  else requireCommand('/usr/bin/say', ['-v', voice, '-r', '185', '-o', referenceAiff, text]);
  const duration = Number(requireCommand('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', referenceAiff]).trim());
  if (!Number.isFinite(duration) || duration < 5 || duration > 15) {
    throw Error('Expected a synthetic reference with 5–15 seconds of audio.');
  }
  requireCommand('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', referenceAiff, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', referenceWav]);
  requireCommand('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=black:s=320x240:r=24:d=${duration}`, '-i', referenceWav, '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', video]);

  studio = createStudio(root);
  stopAsrMonitor = monitorProcess('scripts/transcribe.py');
  const asrStarted = performance.now();
  const { id } = studio.enqueue({ authorized: true, media, kind: 'transcribe', source: linux ? 'en' : 'zh', whisperModel: 'mlx-community/whisper-small-mlx' });
  let job;
  for (let tries = 0; tries < 600; tries++) {
    job = studio.snapshot().jobs.find(item => item.id === id);
    if (['done', 'failed'].includes(job?.status)) break;
    await new Promise(resolveDelay => setTimeout(resolveDelay, 500));
  }
  if (job?.status !== 'done') throw Error(`Whisper application queue failed: ${job?.detail || 'timeout'}`);
  const cues = parseSrt(await (await import('node:fs/promises')).readFile(video + '.original.srt', 'utf8'));
  if (!cues.length || !cues.some(cue => (linux ? /video|studio|speech/i : /[\u3400-\u9fff]/u).test(cue.text))) throw Error('Whisper returned no expected speech cues.');
  const health = await studio.health();
  if (!health.engines.mlxWhisper.inferenceVerified) throw Error('Studio did not record successful Whisper inference.');
  const asrSeconds = Number(((performance.now() - asrStarted) / 1000).toFixed(2));
  const asrResource = stopAsrMonitor();
  stopAsrMonitor = undefined;

  const ecapaStarted = performance.now();
  const ecapaOutput = requireCommand(resolve(project, '.speaker-venv/bin/python'), [resolve(project, 'scripts/verify-ecapa.py'), referenceWav], {
    env: { ...process.env, HF_HUB_DISABLE_PROGRESS_BARS: '1' },
  });
  const ecapa = JSON.parse(ecapaOutput.trim().split('\n').at(-1));
  if (ecapa.status !== 'passed' || ecapa.embeddingDimensions !== 192) throw Error('ECAPA smoke test returned an invalid result.');
  ecapa.seconds = Number(((performance.now() - ecapaStarted) / 1000).toFixed(2));
  recordInferenceVerification(project, whisperEngine, `Whisper app queue recognized ${cues.length} speech cues from local synthetic speech.`);
  recordInferenceVerification(project, 'speechbrain', 'ECAPA embedding helper produced a finite 192-dimensional synthetic-speech embedding.');

  console.log(JSON.stringify({
    status: 'passed',
    fixture: 'Local synthetic speech; no external speaker or cloned voice',
    durationSeconds: Number(duration.toFixed(2)),
    whisper: { status: 'passed', model: linux ? process.env.STUDIO_WHISPER_MODEL || 'Systran/faster-whisper-small' : 'mlx-community/whisper-small-mlx', runtime: health.engines.mlxWhisper.details, cueCount: cues.length, seconds: asrSeconds, ...asrResource, inferenceVerified: health.engines.mlxWhisper.inferenceVerified },
    ecapa,
  }, null, 2));
} finally {
  stopAsrMonitor?.();
  if (studio) await studio.close();
  rmSync(root, { recursive: true, force: true });
}
