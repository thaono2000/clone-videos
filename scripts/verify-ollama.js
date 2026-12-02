import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStudio } from '../src/studio-service.js';
import { recordInferenceVerification } from '../src/ai-verification-store.js';
import { parseSrt, toSrt } from '../src/subtitles.js';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = mkdtempSync(join(tmpdir(), 'studio-ollama-test-'));
const lines = ['你好，很高兴认识你。', '今天我们一起去看看这座城市。', '如果你有时间，晚上可以来找我。', '这件事情比我想象中要复杂一些。', '别担心，我会想办法解决的。', '等所有人都到了，我们再开始。'];
const media = join(root, 'fixture.mp4');
const original = media + '.original.srt';
writeFileSync(media, 'local inference fixture');
writeFileSync(original, toSrt(lines.map((text, index) => ({ start: index * 3, end: index * 3 + 2, text }))));
const studio = createStudio(root);
try {
  const started = performance.now();
  const { id } = studio.enqueue({ authorized: true, media: 'fixture.mp4', kind: 'translate', model: 'qwen3:8b', source: 'zh', target: 'vi', batchSize: 6 });
  let job;
  for (let tries = 0; tries < 600; tries++) {
    job = studio.snapshot().jobs.find(item => item.id === id);
    if (['done', 'failed'].includes(job?.status)) break;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  if (job?.status !== 'done') throw Error(`Ollama inference failed: ${job?.detail || 'timeout'}`);
  const translated = readFileSync(media + '.translated.srt', 'utf8');
  const status = (await studio.health()).engines.ollama;
  if (!status.inferenceVerified || parseSrt(translated).length !== lines.length) throw Error('Ollama result did not pass app validation.');
  recordInferenceVerification(project, 'ollama', 'Qwen3 8B translated six synthetic cues through the application queue.');
  console.log(JSON.stringify({ status: 'passed', model: 'qwen3:8b', cueCount: lines.length, wallSeconds: Number(((performance.now() - started) / 1000).toFixed(2)), inferenceVerified: status.inferenceVerified, output: translated }, null, 2));
} finally {
  await studio.close();
  rmSync(root, { recursive: true, force: true });
}
