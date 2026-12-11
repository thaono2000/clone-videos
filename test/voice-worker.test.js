import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runVoice, stopVoiceWorker } from '../src/voice-worker.js';
const python = process.env.TEST_PYTHON || 'python3';
test('persistent worker accepts two silent reviewed manifests and fails invalid input', {skip: spawnSync(python, ['--version']).status !== 0 || spawnSync('ffmpeg', ['-version']).status !== 0}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'voice-worker-test-'));
  const original = { STUDIO_PERSISTENT_VOICE: process.env.STUDIO_PERSISTENT_VOICE, STUDIO_VOICE_PYTHON: process.env.STUDIO_VOICE_PYTHON, STUDIO_RUST_MIXER: process.env.STUDIO_RUST_MIXER };
  process.env.STUDIO_PERSISTENT_VOICE = '1';
  process.env.STUDIO_VOICE_PYTHON = python;
  delete process.env.STUDIO_RUST_MIXER;
  try {
    for (let i=0; i<2; i++) {
      const manifest = join(dir, 'manifest.json'), output = join(dir, 'voice-'+i+'.wav');
      await writeFile(manifest, JSON.stringify({duration:0.1,cues:[],skippedNoSpeechCues:1,profiles:{},cacheDir:dir}));
      await runVoice(manifest, output, 'voxcpm2-multi');
      const metrics = JSON.parse(await readFile(output+'.metrics.json', 'utf8'));
      assert.equal(metrics.persistent_worker, true);
      assert.equal(metrics.cues_in_output, 0);
    }
    await assert.rejects(runVoice(join(dir,'missing.json'), join(dir,'bad.wav'), 'voxcpm2-multi'));
  } finally {
    stopVoiceWorker();
    for (const [key,value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]; else process.env[key]=value;
    }
    await rm(dir,{recursive:true,force:true});
  }
});
