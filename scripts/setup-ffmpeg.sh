#!/usr/bin/env bash
set -euo pipefail

if command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null; then
  echo "$(ffmpeg -version | head -n 1)"
  echo "$(ffprobe -version | head -n 1)"
  exit 0
fi
if [[ "$(uname -s)" != Darwin ]] || ! command -v brew >/dev/null; then
  echo 'Cài FFmpeg và FFprobe theo hệ điều hành, ví dụ trên macOS: brew install ffmpeg.'
  exit 1
fi
brew install ffmpeg
command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null
echo 'FFmpeg và FFprobe đã cài.'
