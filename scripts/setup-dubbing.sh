#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "$(uname -s)" == Linux ]]; then exec bash scripts/setup-linux.sh dubbing; fi
if [[ "$(uname -s)" != Darwin ]]; then echo 'Lồng tiếng hiện dùng giọng macOS (say) và chỉ chạy trên Mac.'; exit 1; fi
if [[ -n "${PYTHON_BIN:-}" ]]; then
  PYTHON="$PYTHON_BIN"
elif [[ -x .venv/bin/python ]]; then
  PYTHON=".venv/bin/python"
else
  PYTHON="python3"
fi
command -v "$PYTHON" >/dev/null || [[ -x "$PYTHON" ]] || { echo 'Cần cài Python 3.9 trở lên (ví dụ: brew install python@3.12).'; exit 1; }
"$PYTHON" -c 'import sys; raise SystemExit(sys.version_info < (3, 9))' || { echo 'Cần Python 3.9 trở lên để cài Demucs.'; exit 1; }
"$PYTHON" -m venv .dubbing-venv
.dubbing-venv/bin/python -m pip install --upgrade pip
.dubbing-venv/bin/python -m pip install 'demucs==4.0.1' 'soundfile==0.13.1'
echo 'Demucs ready. The separation model downloads on first dubbing job.'
