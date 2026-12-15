import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const engines = new Set(['faster-whisper', 'voxcpm2-gguf', 'mlx-whisper', 'ollama', 'demucs', 'pyannote', 'speechbrain', 'voxcpm2', 'voxcpm2-8bit', 'ffmpeg']);

// Used by the explicit local smoke-test commands after they validate real output.
export function recordInferenceVerification(root, engine, details) {
  if (!engines.has(engine)) throw Error(`Unknown AI engine: ${engine}`);
  const stateDir = resolve(root, '.download-state');
  mkdirSync(stateDir, { recursive: true });
  const db = new DatabaseSync(resolve(stateDir, 'studio.sqlite'));
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS studio_engine_checks(
        engine TEXT PRIMARY KEY,
        verified_at TEXT NOT NULL,
        details TEXT NOT NULL
      );`);
    db.prepare(`INSERT INTO studio_engine_checks(engine,verified_at,details) VALUES (?,?,?)
      ON CONFLICT(engine) DO UPDATE SET verified_at=excluded.verified_at,details=excluded.details`)
      .run(engine, new Date().toISOString(), String(details || '').trim().slice(0, 300));
  } finally {
    db.close();
  }
}
