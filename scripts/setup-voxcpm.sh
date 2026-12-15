#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "$(uname -s)" == Linux ]]; then exec bash scripts/setup-linux.sh voice; fi
if [[ "$(uname -s)" != Darwin || "$(uname -m)" != arm64 ]]; then
  echo 'VoxCPM2 MLX cần macOS Apple Silicon.'
  exit 1
fi
PYTHON="${PYTHON_BIN:-python3.12}"
command -v "$PYTHON" >/dev/null || [[ -x "$PYTHON" ]] || { echo 'Cài Python 3.12: brew install python@3.12'; exit 1; }
"$PYTHON" -c 'import sys; raise SystemExit(sys.version_info < (3, 10))' || { echo 'MLX-Audio cần Python 3.10 trở lên.'; exit 1; }
"$PYTHON" -m venv .voxcpm-venv
.voxcpm-venv/bin/python -m pip install --upgrade pip
.voxcpm-venv/bin/python -m pip install 'mlx-audio==0.6.8'
echo 'VoxCPM2 MLX ready. Model weights (~2.3 GB) download on first dubbing job.'
