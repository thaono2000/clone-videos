"""Cache only successful ASR transcripts of identical PCM under an immutable model."""
import hashlib
import json
import os
import tempfile
from importlib.metadata import version
from pathlib import Path

MAX_ENTRIES = 20000
MAX_BYTES = 16 * 1024 * 1024


def pinned_model(model):
    """Return a local HF snapshot and stable namespace, or disable disk reuse."""
    original = model
    try:
        from huggingface_hub import snapshot_download
        import asr_runtime
        model = asr_runtime.model_id(model)
        packages = ('faster-whisper', 'ctranslate2') if asr_runtime.linux() else ('mlx-whisper', 'mlx')
        snapshot = Path(snapshot_download(repo_id=model, local_files_only=True))
        revision = snapshot.name
        if len(revision) != 40 or any(c not in '0123456789abcdef' for c in revision):
            return original, None
        if not (snapshot / 'config.json').is_file():
            return original, None
        namespace = json.dumps(['pcm16le-16000-vi-transcribe-v1', model, revision,
                                *[version(package) for package in packages]], separators=(',', ':'))
        return str(snapshot), namespace
    except Exception:
        # Optional local-cache discovery must not prevent normal model loading.
        return original, None


class TranscriptCache:
    def __init__(self, path, namespace):
        self.path = Path(path) if path is not None and namespace else None
        self.namespace = namespace
        self.entries = {}
        self.hits = 0
        self.misses = 0
        if self.path:
            try:
                if self.path.stat().st_size <= MAX_BYTES:
                    payload = json.loads(self.path.read_text(encoding='utf8'))
                    if payload.get('namespace') == namespace and isinstance(payload.get('entries'), dict):
                        self.entries = {k: v for k, v in list(payload['entries'].items())[-MAX_ENTRIES:]
                                        if isinstance(k, str) and isinstance(v, str) and v.strip() and len(v) <= 4000}
            except (OSError, ValueError, AttributeError):
                pass

    def transcribe(self, pcm, infer):
        return self.transcribe_many([pcm], lambda batch: [infer(batch[0])])[0]

    def transcribe_many(self, windows, infer):
        """Resolve exact hits before batching. Keep the original row order, including blanks."""
        results = [''] * len(windows)
        missing = {}
        for index, pcm in enumerate(windows):
            if not pcm:
                continue
            key = hashlib.sha256(pcm).hexdigest()
            if key in self.entries:
                self.hits += 1
                results[index] = self.entries[key]
            else:
                missing.setdefault(key, []).append(index)
        if missing:
            self.misses += len(missing)
            transcripts = infer([windows[indices[0]] for indices in missing.values()])
            if len(transcripts) != len(missing):
                raise ValueError('Missing or extra ASR transcripts')
            for (key, indices), value in zip(missing.items(), transcripts):
                text = str(value or '').strip()
                for index in indices:
                    results[index] = text
                if text and len(text) <= 4000:
                    self.hits += len(indices) - 1
                    self.entries[key] = text
                    if len(self.entries) > MAX_ENTRIES:
                        self.entries.pop(next(iter(self.entries)))
        return results

    def save(self):
        if not self.path:
            return
        tmp = None
        try:
            payload = json.dumps({'namespace': self.namespace, 'entries': self.entries}, ensure_ascii=False)
            if len(payload.encode('utf8')) > MAX_BYTES:
                return
            with tempfile.NamedTemporaryFile(mode='w', encoding='utf8', dir=self.path.parent,
                                             prefix='.asr-cache-', delete=False) as f:
                tmp = Path(f.name)
                f.write(payload)
            os.replace(tmp, self.path)
        except OSError:
            pass  # Cache is optional; never convert a cache write failure into an ASR failure.
        finally:
            if tmp is not None:
                try:
                    tmp.unlink(missing_ok=True)
                except OSError:
                    pass
