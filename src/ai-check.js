import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inspectAI } from './ai-health.js';
import { pythonPath, speakerPythonPath, voicePythonPath, dubbingPythonPath } from './studio-engine.js';

// Do not initialize a second Studio queue while a render is running.
const root = resolve(process.env.VIDEO_DOWNLOADER_ROOT || resolve(homedir(), 'Downloads/video-downloader'));
const verifications = [];
for (const directory of new Set([process.cwd(), root])) {
  const file = resolve(directory, '.download-state/studio.sqlite');
  if (!existsSync(file)) continue;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='studio_engine_checks'").get()) {
      verifications.push(...db.prepare('SELECT engine,verified_at,details FROM studio_engine_checks').all());
    }
  } finally { db.close(); }
}
const health = await inspectAI({
  pythonPath: pythonPath(), dubbingPythonPath: dubbingPythonPath(),
  speakerPythonPath: speakerPythonPath(), voicePythonPath: voicePythonPath(), verifications,
});
console.log(JSON.stringify({ root, ...health }, null, 2));
const required = ['mlxWhisper', 'ollama', 'demucs', 'pyannote', 'speechbrain', 'voxcpm2', 'ffmpeg'];
if (required.some(key => !health.engines[key]?.ready)) process.exitCode = 1;
