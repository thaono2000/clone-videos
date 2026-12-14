"""Optional accelerators for the repository's pinned mlx-audio VoxCPM2 generator."""
from functools import lru_cache
from importlib.metadata import PackageNotFoundError, version


class ReferenceEncoder:
    """One model group within one job. Never mutate the shared model or persist features."""

    def __init__(self, model, evaluate):
        self.model = model

        @lru_cache(maxsize=16)
        def encode(identity, path, padding, trim):
            features = model._encode_wav(path, padding_mode=padding, trim_silence_vad=trim)
            evaluate(features)  # Materialize once, not an unevaluated graph per cue.
            return features

        self.encode = encode

    def for_task(self, task):
        config = task['config']
        identity = (config['model'], task['profile']['id'], task['reference_hash'],
                    task['reference_text'], config['inference_timesteps'], config['cfg_value'])
        return _GenerationView(self, identity)


class _GenerationView:
    """Bind the audited 0.6.8 generator to a read-only view, overriding only VAE input."""

    def __init__(self, encoder, identity):
        self.encoder = encoder
        self.identity = identity

    def __getattr__(self, name):
        return getattr(self.encoder.model, name)

    def _encode_wav(self, audio_input, padding_mode="right", trim_silence_vad=False):
        if not isinstance(audio_input, str):
            raise TypeError("Expected a validated VoxCPM2 reference path")
        return self.encoder.encode(self.identity, audio_input, padding_mode, trim_silence_vad)

    def generate(self, **kwargs):
        return type(self.encoder.model).generate(self, **kwargs)


def reference_encoder(model, evaluate):
    # This internal hook is version-specific. Other versions retain direct generation.
    if (type(model).__module__ != "mlx_audio.tts.models.voxcpm2.voxcpm2"
            or type(model).__name__ != "Model" or not callable(getattr(model, "_encode_wav", None))):
        return None
    try:
        if version("mlx-audio") == "0.6.8":
            return ReferenceEncoder(model, evaluate)
    except PackageNotFoundError:
        pass
    return None
