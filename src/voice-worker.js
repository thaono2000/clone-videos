import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, voicePythonPath } from './studio-engine.js';
const script = resolve(dirname(fileURLToPath(import.meta.url)), '../scripts/voice_worker.py');
const legacy = resolve(dirname(script), 'create_dub_audio.py');
const timeout = 6 * 3600000;
let child = null, pending = null, idle = null, tail = Promise.resolve();
function stop(reason = Error('Voice worker stopped')) {
  clearTimeout(idle);
  const current = child;
  child = null;
  if (pending && pending.child === current) pending.finish(reason);
  if (!current) return;
  try {
    if (process.platform !== 'win32' && current.pid) process.kill(-current.pid, 'SIGKILL');
    else current.kill('SIGKILL');
  } catch { current.kill('SIGKILL'); }
}
export function stopVoiceWorker() { stop(); }
function start() {
  const current = spawn(voicePythonPath(), ['-u', script], {
    stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32'
  });
  child = current;
  const fail = error => { if (child === current) stop(error); };
  current.once('error', fail);
  current.once('exit', (code, signal) => fail(Error('Voice worker exited: ' + (code ?? signal))));
  current.stdin.on('error', fail);
  createInterface({ input: current.stdout, crlfDelay: Infinity }).on('line', line => {
    if (child !== current || !pending) return;
    try {
      const message = JSON.parse(line);
      if (message.id !== pending.id) throw Error('Voice worker protocol mismatch');
      pending.finish(message.ok ? null : Error(message.error || 'Voice worker failed'));
    } catch (error) { fail(error); }
  });
  createInterface({ input: current.stderr, crlfDelay: Infinity }).on('line', line => {
    if (child === current && pending) {
      if (/^STUDIO_PROGRESS=\d+$/.test(line)) pending.progress?.(Number(line.slice(16)));
      else pending.stderr = (pending.stderr + '\n' + line).slice(-2500);
    }
  });
  return current;
}
async function request(manifest, output, engine, { signal, progress } = {}) {
  signal?.throwIfAborted();
  clearTimeout(idle);
  const current = child || start();
  return new Promise((resolveRequest, reject) => {
    const id = randomUUID();
    const onAbort = () => stop(Error('Đã hủy.'));
    const timer = setTimeout(() => stop(Error('Voice worker timed out')), timeout);
    const finish = error => {
      const details = pending?.stderr;
      pending = null;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(Error(error.message + (details ? '\n' + details : '')));
      else resolveRequest();
      if (child === current) {
        const ms = Math.max(1000, Math.min(600000, Number(process.env.STUDIO_VOICE_IDLE_MS) || 60000));
        idle = setTimeout(() => { if (child === current && !pending) stop(); }, ms);
        idle.unref();
      }
    };
    pending = { id, child: current, finish, progress, stderr: '' };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) return onAbort();
    current.stdin.write(JSON.stringify({ id, op: 'generate', manifest, output, engine }) + '\n', error => {
      if (error && child === current) stop(error);
    });
  });
}
export function runVoice(manifest, output, engine, options = {}) {
  if (process.env.STUDIO_PERSISTENT_VOICE !== '1') {
    return run(voicePythonPath(), [legacy, manifest, output, engine], { timeout, ...options });
  }
  const result = tail.then(() => request(manifest, output, engine, options));
  tail = result.catch(() => {});
  return result;
}
