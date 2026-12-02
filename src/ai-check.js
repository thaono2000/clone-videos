import { resolve } from 'node:path';
import { createStudio } from './studio-service.js';

const root = resolve(process.env.VIDEO_DOWNLOADER_ROOT || process.cwd());
const studio = createStudio(root);
try {
  const health = await studio.health();
  console.log(JSON.stringify({ root, ...health }, null, 2));
  const required = ['mlxWhisper', 'ollama', 'demucs', 'pyannote', 'speechbrain', 'voxcpm2', 'ffmpeg'];
  if (required.some(key => !health.engines[key]?.ready)) process.exitCode = 1;
} finally {
  await studio.close();
}
