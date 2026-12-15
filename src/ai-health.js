import { fileURLToPath } from 'node:url';
import { linux, whisperEngine, voiceEngine } from './ai-platform.js';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const pyCheck = (python, code, timeout = 60000) => {
  const result = spawnSync(python, ['-c', code], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, maxBuffer: 1024 * 1024 });
  return { ok: result.status === 0, output: String(result.stdout || result.stderr || '').trim().slice(0, 300) };
};
export const modelCached = repo => {
  const cache = process.env.HF_HUB_CACHE || resolve(process.env.HF_HOME || resolve(homedir(), '.cache/huggingface'), 'hub');
  const modelDir = resolve(cache, `models--${repo.replaceAll('/', '--')}`, 'snapshots');
  const containsWeights = (directory, depth = 0) => {
    if (depth > 8) return false;
    try {
      return readdirSync(directory).some(file => {
        const path = resolve(directory, file), stat = statSync(path);
        return stat.isFile() ? /\.(?:safetensors|bin|ckpt|onnx|npz)$/i.test(file) : stat.isDirectory() && containsWeights(path, depth + 1);
      });
    } catch { return false; }
  };
  return containsWeights(modelDir);
};
const torchModelCached = prefix => {
  const directory = process.env.TORCH_HOME || resolve(homedir(), '.cache/torch');
  try { return readdirSync(resolve(directory, 'hub/checkpoints')).some(file => file.startsWith(prefix) && statSync(resolve(directory, 'hub/checkpoints', file)).isFile()); }
  catch { return false; }
};
const speechbrainCached = () => {
  const directory = resolve(process.env.SPEECHBRAIN_CACHE || resolve(homedir(), '.cache/speechbrain/spkrec-ecapa-voxceleb'));
  try { return readdirSync(directory).some(file => /\.ckpt$|embedding_model|classifier/i.test(file)); }
  catch { return false; }
};
const status = (installed, downloaded, runtimeReady, verification, details = '') => ({
  installed: Boolean(installed), modelDownloaded: downloaded === null ? null : Boolean(downloaded),
  runtimeReady: Boolean(runtimeReady), inferenceVerified: Boolean(verification),
  ready: Boolean(runtimeReady && verification && downloaded !== false), details,
});

export async function inspectAI({ pythonPath, dubbingPythonPath, speakerPythonPath, voicePythonPath, verifications = [] }) {
  const verified = new Map(verifications.map(v => [v.engine, v]));
  const done = key => verified.get(key) || verified.get(key.replaceAll('-', '_'));
  const scripts = fileURLToPath(new URL('../scripts/', import.meta.url));
  const local = 'import sys; sys.path.insert(0,' + JSON.stringify(scripts) + '); ';
  const asrInstalled = pyCheck(pythonPath, "import importlib.util; assert importlib.util.find_spec('" + (linux ? 'faster_whisper' : 'mlx_whisper') + "')").ok;
  const override = process.env.STUDIO_WHISPER_MODEL;
  const asrModel = linux
    ? override ? existsSync(resolve(override, 'model.bin')) || modelCached(override)
      : modelCached('Systran/faster-whisper-small') || modelCached('Systran/faster-whisper-large-v3')
    : modelCached('mlx-community/whisper-small-mlx') || modelCached('mlx-community/whisper-large-v3-mlx');
  const asrProbe = asrInstalled && pyCheck(pythonPath, linux
    ? local + "import faster_whisper, asr_runtime; print(asr_runtime.device())"
    : "import mlx_whisper, mlx.core as mx; assert mx.default_device().type == mx.DeviceType.gpu");
  const asrRuntime = asrProbe?.ok;
  const demucsInstalled = pyCheck(dubbingPythonPath, "import importlib.util; assert importlib.util.find_spec('demucs')").ok;
  const demucsModel = torchModelCached('955717e8');
  const demucsRuntime = demucsInstalled && pyCheck(dubbingPythonPath, "import torch, demucs; assert torch.__version__").ok;
  const speakerInstalled = pyCheck(speakerPythonPath, "import importlib.util; assert importlib.util.find_spec('pyannote.audio') and importlib.util.find_spec('speechbrain')").ok;
  const pyannoteModel = modelCached('pyannote/speaker-diarization-community-1');
  const ecapaModel = speechbrainCached() || modelCached('speechbrain/spkrec-ecapa-voxceleb');
  const speakerRuntime = speakerInstalled && pyCheck(speakerPythonPath, "import torch; from pyannote.audio import Pipeline; from speechbrain.inference.speaker import SpeakerRecognition").ok;
  const hfTokenConfigured = Boolean(process.env.HF_TOKEN || process.env.HUGGING_FACE_HUB_TOKEN) || pyCheck(speakerPythonPath, "from huggingface_hub import get_token; assert get_token()").ok;
  const ggufRoot = resolve(scripts, '../.studio-linux');
  const ttsInstalled = linux ? existsSync(voicePythonPath) && existsSync(resolve(ggufRoot, 'build/studio-voxcpm'))
    : pyCheck(voicePythonPath, "import importlib.util; assert importlib.util.find_spec('mlx_audio')").ok;
  const ttsModel = linux ? ['VoxCPM2-BaseLM-Q8_0.gguf', 'VoxCPM2-Acoustic-F16.gguf'].every(file => existsSync(resolve(ggufRoot, file)))
    : modelCached('mlx-community/VoxCPM2-4bit');
  const ttsEightBitModel = !linux && modelCached('mlx-community/VoxCPM2-8bit');
  const ttsProbe = ttsInstalled && pyCheck(voicePythonPath, linux
    ? local + "import linux_voice; print(linux_voice.backend())"
    : "import mlx.core as mx; from mlx_audio.tts.utils import load_model; assert mx.default_device().type == mx.DeviceType.gpu");
  const ttsRuntime = ttsProbe?.ok;
  const ff = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 5000 }).status === 0;
  const fp = spawnSync('ffprobe', ['-version'], { stdio: 'ignore', timeout: 5000 }).status === 0;
  const ffmpeg = status(ff && fp, null, ff && fp, done('ffmpeg'), ff && fp ? 'FFmpeg và FFprobe đã cài.' : 'Thiếu FFmpeg hoặc FFprobe.');
  const [ollama, models] = await (async () => {
    try {
      const response = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(2500) });
      if (!response.ok) return [false, []];
      return [true, (await response.json()).models?.map(model => model.name) || []];
    } catch { return [false, []]; }
  })();
  const localTranslationModel = models.some(name => name === 'qwen3:8b' || name.startsWith('qwen3:8b-'));
  const checks = {
    // Preserve the Studio API keys, but keep inference evidence separate per backend.
    mlxWhisper: status(asrInstalled, asrModel, asrRuntime, done(whisperEngine), linux
      ? !asrInstalled ? 'Chạy npm run setup:ai.' : !asrRuntime ? asrProbe.output :
        'Faster Whisper · ' + asrProbe.output.trim().split('\n').at(-1) + (asrModel ? '' : ' · Model tải ở lần nhận diện đầu.')
      : !asrInstalled ? 'Cài MLX Whisper bằng npm run setup:ai.' : !asrRuntime ? 'MLX chưa khởi tạo GPU runtime.' : !asrModel ? 'Whisper model tải ở lần nhận diện đầu tiên.' : 'MLX GPU và model Whisper đã sẵn.'),
    ollama: status(ollama, localTranslationModel, ollama && localTranslationModel, done('ollama'), !ollama ? 'Ollama chưa chạy local.' : localTranslationModel ? 'qwen3:8b đã tải.' : 'Chưa tải qwen3:8b.'),
    demucs: status(demucsInstalled, demucsModel, demucsRuntime, done('demucs'), !demucsInstalled ? 'Cài Demucs bằng npm run setup:dubbing.' : !demucsRuntime ? 'Không khởi tạo được Torch/Demucs runtime.' : !demucsModel ? 'htdemucs (955717e8) tải ở lần tách âm thanh đầu tiên.' : 'Demucs runtime và model htdemucs đã sẵn.'),
    pyannote: status(speakerInstalled, pyannoteModel, speakerRuntime, done('pyannote'), !speakerInstalled ? 'Cài Pyannote/SpeechBrain bằng npm run setup:speakers.' : !pyannoteModel ? 'Community-1 chưa tải; chấp nhận điều khoản model và đăng nhập Hugging Face.' : !speakerRuntime ? 'Không khởi tạo được Pyannote runtime.' : 'Community-1 đã có cache local.'),
    speechbrain: status(speakerInstalled, ecapaModel, speakerRuntime, done('speechbrain'), !speakerInstalled ? 'Cài Pyannote/SpeechBrain bằng npm run setup:speakers.' : !ecapaModel ? 'ECAPA-TDNN tải ở lần phân tích đầu tiên.' : !speakerRuntime ? 'Không khởi tạo được SpeechBrain runtime.' : 'ECAPA-TDNN đã có cache local.'),
    voxcpm2: status(ttsInstalled, ttsModel, ttsRuntime, done(voiceEngine), linux
      ? !ttsInstalled || !ttsModel ? 'Chạy npm run setup:voxcpm.' : !ttsRuntime ? ttsProbe.output :
        'VoxCPM2 GGUF Q8 · ' + ttsProbe.output
      : !ttsInstalled ? 'Cài MLX-Audio bằng npm run setup:voxcpm.' : !ttsRuntime ? 'VoxCPM2 chưa khởi tạo được MLX GPU runtime.' : !ttsModel ? 'Model VoxCPM2 tải ở lần tổng hợp đầu tiên.' : done('voxcpm2') ? 'VoxCPM2 đã tạo giọng theo audio tham chiếu thành công.' : 'Model và MLX đã sẵn; chưa xác minh clone giọng theo audio tham chiếu.'),
    ...(!linux && { voxcpm2EightBit: status(ttsInstalled, ttsEightBitModel, ttsRuntime, done('voxcpm2-8bit'), !ttsInstalled ? 'Cài MLX-Audio bằng npm run setup:voxcpm.' : !ttsRuntime ? 'VoxCPM2 chưa khởi tạo được MLX GPU runtime.' : !ttsEightBitModel ? 'Model 8-bit chưa tải; Fast Mode 4-bit vẫn dùng độc lập.' : done('voxcpm2-8bit') ? 'VoxCPM2 8-bit đã tạo giọng theo audio tham chiếu thành công.' : 'Model 8-bit đã có cache; chưa xác minh inference clone riêng.') }),
    ffmpeg,
  };
  return { platform: process.platform, engines: checks, models, python: asrInstalled, ollama, demucs: demucsInstalled, say: existsSync('/usr/bin/say'), voxcpm: ttsInstalled, speaker: speakerInstalled, hfTokenConfigured };
}
