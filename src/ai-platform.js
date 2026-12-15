export const linux = process.platform === 'linux';
export const whisperEngine = linux ? 'faster-whisper' : 'mlx-whisper';
export const voiceEngine = linux ? 'voxcpm2-gguf' : 'voxcpm2';
export const whisperIdentity = model => linux ? [whisperEngine, process.env.STUDIO_WHISPER_MODEL || model] : model;
