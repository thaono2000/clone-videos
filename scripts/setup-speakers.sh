#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "$(uname -s)" == Linux ]]; then exec bash scripts/setup-linux.sh speakers; fi
if [[ "$(uname -s)" != Darwin || "$(uname -m)" != arm64 ]]; then
  echo 'Speaker analysis is configured for macOS Apple Silicon.'
  exit 1
fi
PYTHON="${PYTHON_BIN:-python3.12}"
command -v "$PYTHON" >/dev/null || [[ -x "$PYTHON" ]] || { echo 'Cài Python 3.12: brew install python@3.12'; exit 1; }
"$PYTHON" -c 'import sys; raise SystemExit(sys.version_info < (3, 10))' || { echo 'Pyannote và SpeechBrain cần Python 3.10 trở lên.'; exit 1; }
"$PYTHON" -m venv .speaker-venv
.speaker-venv/bin/python -m pip install --upgrade pip
.speaker-venv/bin/python -m pip install 'pyannote.audio==4.1.1' 'speechbrain==1.1.2'
echo 'Speaker stack installed. Accept pyannote Community-1 terms, then run hf auth login before first local diarization.'
echo 'Model files are downloaded on first analysis; this script does not mark inference as verified.'
