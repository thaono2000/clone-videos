#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "$(uname -s)" == Linux ]]; then exec bash scripts/setup-linux.sh asr; fi
if [[ "$(uname -s)" != Darwin || "$(uname -m)" != arm64 ]]; then echo 'MLX Whisper requires macOS Apple Silicon. You can still import SRT and use Ollama.'; exit 1; fi
PYTHON="${PYTHON_BIN:-python3.12}"
command -v "$PYTHON" >/dev/null || { echo 'Install Python 3.12: brew install python@3.12'; exit 1; }
"$PYTHON" -m venv .venv
.venv/bin/python -m pip install --upgrade pip
.venv/bin/python -m pip install 'mlx-whisper==0.4.3'
echo 'MLX Whisper ready. The model weights download on first transcription.'
echo 'Start Ollama separately; install a local model: ollama pull qwen3:8b'
