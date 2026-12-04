#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PYTHON="$ROOT/.venv/bin/python"
if [[ ! -x "$PYTHON" ]]; then PYTHON="$(command -v python3.12 || command -v python3)"; fi
UPSTREAM="https://github.com/TaoRuijie/TalkNet-ASD.git"
PIN="6d6821479af485e251c4991487e40573b42181b4"
RUNTIME="$ROOT/.download-state/tools/talknet-asd-runtime"
MODEL="$ROOT/.download-state/models/talknet/pretrain_TalkSet.model"
mkdir -p "$(dirname "$RUNTIME")" "$(dirname "$MODEL")"
if [[ ! -d "$RUNTIME/.git" ]]; then
  git clone --filter=blob:none "$UPSTREAM" "$RUNTIME"
fi
git -C "$RUNTIME" fetch --depth 1 origin "$PIN"
git -C "$RUNTIME" checkout --detach "$PIN"
git -C "$RUNTIME" reset --hard "$PIN"
"$PYTHON" -m pip install -r "$ROOT/requirements-active-speaker.txt"
"$PYTHON" "$ROOT/scripts/patch_talknet_runtime.py" "$RUNTIME"
S3FD_MODEL="$RUNTIME/model/faceDetector/s3fd/sfd_face.pth"
if [[ ! -s "$S3FD_MODEL" ]]; then
  "$PYTHON" -m gdown --id 1KafnHz7ccT-3IyddBsL5yi2xGtxAKypt -O "$S3FD_MODEL"
fi
if [[ ! -s "$S3FD_MODEL" || $(stat -f%z "$S3FD_MODEL") -lt 1000000 ]]; then
  echo "S3FD pretrained weights are missing or implausibly small." >&2
  exit 1
fi
if [[ ! -s "$MODEL" ]]; then
  "$PYTHON" -m gdown --id 1AbN9fCf9IexMxEKXLQY2KYBlb-IhSEea -O "$MODEL"
fi
if [[ ! -s "$MODEL" || $(stat -f%z "$MODEL") -lt 1000000 ]]; then
  echo "TalkNet pretrained weights are missing or implausibly small." >&2
  exit 1
fi
echo "Local TalkNet-ASD ready. Run: .venv/bin/python scripts/run_active_speaker.py --video <authorized.mp4> --start <seconds> --duration <seconds>"
