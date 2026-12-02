import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { modelCached } from '../src/ai-health.js';

test('HF cache detection finds Pyannote weights in nested model folders', () => {
  const cache = resolve(tmpdir(), `ai-health-${process.pid}-${Date.now()}`);
  const previous = process.env.HF_HUB_CACHE;
  process.env.HF_HUB_CACHE = cache;
  try {
    assert.equal(modelCached('pyannote/speaker-diarization-community-1'), false);
    const weights = resolve(cache, 'models--pyannote--speaker-diarization-community-1', 'snapshots', 'revision', 'segmentation');
    mkdirSync(weights, { recursive: true });
    writeFileSync(resolve(weights, 'pytorch_model.bin'), 'test weights');
    assert.equal(modelCached('pyannote/speaker-diarization-community-1'), true);
  } finally {
    if (previous === undefined) delete process.env.HF_HUB_CACHE;
    else process.env.HF_HUB_CACHE = previous;
    rmSync(cache, { recursive: true, force: true });
  }
});
