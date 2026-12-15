#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
fail() { echo "$*" >&2; exit 1; }
[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] || fail 'Bộ cài này dành cho Ubuntu x86_64.'
python_bin="${PYTHON_BIN:-python3}"
"$python_bin" -c 'import sys; assert (3,11) <= sys.version_info[:2] <= (3,13)' || fail 'Chọn Python 3.11–3.13 bằng PYTHON_BIN.'
for tool in ffmpeg ffprobe; do command -v "$tool" >/dev/null || fail 'Cài ffmpeg bằng apt trước.'; done
mode="${STUDIO_DEVICE:-auto}"
case "$mode" in
  cpu) device=cpu ;;
  auto|cuda)
    if nvidia-smi -L 2>/dev/null | grep -q '^GPU '; then device=cuda
    elif [[ $mode == cuda ]]; then fail 'CUDA được yêu cầu nhưng nvidia-smi chưa thấy GPU.'
    else device=cpu; fi ;;
  *) fail 'STUDIO_DEVICE phải là auto, cpu hoặc cuda.' ;;
esac
echo "Ubuntu · $device"
venv() {
  "$python_bin" -m venv "$1" || fail 'Cài python3-venv khớp với phiên bản Python đã chọn.'
  py="$PWD/$1/bin/python"
  "$py" -m pip install -U pip
}
asr() {
  venv .venv
  local packages=(socksio faster-whisper==1.2.1 av==16.1.0 ctranslate2==4.9.3)
  if [[ $device == cuda ]]; then packages+=(nvidia-cublas-cu12 nvidia-cudnn-cu12); fi
  "$py" -m pip install "${packages[@]}"
  "$py" -c "import faster_whisper, sys; sys.path.insert(0, 'scripts'); import asr_runtime; print('Whisper', asr_runtime.device())"
}
torch_env() {
  venv "$1"
  local wheel=cpu
  if [[ $device == cuda ]]; then wheel=cu126; fi
  "$py" -m pip install --index-url "https://download.pytorch.org/whl/$wheel" \
    "torch==2.8.0+$wheel" "torchaudio==2.8.0+$wheel"
  "$py" -c "import torch, torchaudio; print('Torch CUDA', torch.cuda.is_available()); assert '$mode' != 'cuda' or torch.cuda.is_available()"
}
dubbing() {
  torch_env .dubbing-venv
  "$py" -m pip install torch==2.8.0 torchaudio==2.8.0 demucs==4.0.1 soundfile==0.13.1
  "$py" -c 'import demucs.separate'
}
speakers() {
  torch_env .speaker-venv
  "$py" -m pip install torch==2.8.0 torchaudio==2.8.0 socksio pytorch-metric-learning==2.9.0 pyannote.audio==4.1.1 speechbrain==1.1.2 torchcodec==0.7.0
  "$py" -c 'from pyannote.audio import Pipeline; from speechbrain.inference.speaker import SpeakerRecognition'
  echo 'Community-1 cần chấp nhận điều khoản model và đăng nhập .speaker-venv/bin/hf auth login.'
}
home="$PWD/.studio-linux"
weight() {
  local file="$home/$1" hash="$2"
  local revision=169f64d8b98bbaab1761e4ca3a83e6af653456cc
  if [[ -f $file ]] && echo "$hash  $file" | sha256sum -c -; then return; fi
  curl --fail --location --retry 4 --continue-at - --output "$file.part" \
    "https://huggingface.co/DennisHuang648/VoxCPM2-GGUF/resolve/$revision/$1"
  if ! echo "$hash  $file.part" | sha256sum -c -; then
    rm -f "$file.part"
    fail "Sai SHA-256 của $1. Chạy lại npm run setup:voxcpm."
  fi
  mv "$file.part" "$file"
}
voice() {
  for tool in git curl g++ make; do command -v "$tool" >/dev/null || fail "Thiếu $tool. Cài git curl build-essential."; done
  venv .voxcpm-venv
  "$py" -m pip install numpy cmake ninja
  export PATH="$PWD/.voxcpm-venv/bin:$PATH"
  local rev=76819dd4b11132bc73cb0a5c0855571a6ea3999f
  local src="$home/omni-$rev"
  if [[ ! -d $src/.git ]]; then git init -q "$src"; fi
  if ! git -C "$src" cat-file -e "$rev^{commit}" 2>/dev/null; then
    git -C "$src" fetch --depth=1 https://github.com/tc-mb/llama.cpp-omni.git "$rev"
  fi
  git -C "$src" checkout --detach "$rev"
  # Remove a duplicate template instantiation and accept cached AudioVAE features.
  local patch="$PWD/native/voxcpm/runtime.patch"
  if ! git -C "$src" apply --reverse --check "$patch" 2>/dev/null; then
    git -C "$src" apply "$patch"
  fi
  local cuda=(-DGGML_CUDA=OFF)
  local tts_mode="${STUDIO_TTS_DEVICE:-$mode}"
  export PATH="${CUDA_HOME:-/usr/local/cuda}/bin:$PATH"
  if [[ $tts_mode != cpu && $device == cuda ]]; then
    if command -v nvcc >/dev/null; then
      local arch
      arch=$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader | sed -n '1s/\.//p')
      cuda=(-DGGML_CUDA=ON "-DCMAKE_CUDA_ARCHITECTURES=${arch:-native}")
    elif [[ $tts_mode == cuda ]]; then fail 'Cần CUDA Toolkit (nvcc) để build VoxCPM2 CUDA.'
    else echo 'Thiếu nvcc. VoxCPM2 sẽ dùng CPU. Cài CUDA Toolkit rồi chạy lại npm run setup:voxcpm để bật GPU.' >&2; fi
  fi
  cmake -S native/voxcpm -B "$home/build" -G Ninja -DOMNI_SOURCE="$src" -DCMAKE_BUILD_TYPE=Release "${cuda[@]}"
  cmake --build "$home/build" --target studio-voxcpm -j "${STUDIO_BUILD_JOBS:-4}"
  "$home/build/studio-voxcpm" --check
  weight VoxCPM2-BaseLM-Q8_0.gguf 0113177abd11303503bf0b705e1613ec5f0a8508cc74a7dfd0f99312b962a962
  weight VoxCPM2-Acoustic-F16.gguf 5bde898488ad635ff55d24da53543768fa33d5e5cdc538ce190e5ef831038e85
  "$py" -c "import sys; sys.path.insert(0, 'scripts'); import linux_voice; print('VoxCPM2', linux_voice.backend())"
}
case "${1:-all}" in
  asr) asr ;;
  speakers) speakers ;;
  dubbing) dubbing ;;
  voice) voice ;;
  all) asr; dubbing; speakers; voice ;;
  *) fail 'Chọn all, asr, dubbing, speakers hoặc voice.' ;;
esac
