import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { recordInferenceVerification } from '../src/ai-verification-store.js';

test('local smoke-test verification is persisted only after an explicit validated inference', () => {
  const root = mkdtempSync(resolve(tmpdir(), 'ai-verification-store-'));
  try {
    recordInferenceVerification(root, 'mlx-whisper', 'Synthetic ASR output validated.');
    let db = new DatabaseSync(resolve(root, '.download-state/studio.sqlite'));
    const first = db.prepare('SELECT engine,details FROM studio_engine_checks').get();
    assert.equal(first.engine, 'mlx-whisper');
    assert.equal(first.details, 'Synthetic ASR output validated.');
    db.close();

    recordInferenceVerification(root, 'mlx-whisper', 'Updated successful check.');
    db = new DatabaseSync(resolve(root, '.download-state/studio.sqlite'));
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM studio_engine_checks').get().count, 1);
    assert.equal(db.prepare('SELECT details FROM studio_engine_checks WHERE engine=?').get('mlx-whisper').details, 'Updated successful check.');
    db.close();
    assert.throws(() => recordInferenceVerification(root, 'not-an-engine', 'fake'), /Unknown AI engine/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
