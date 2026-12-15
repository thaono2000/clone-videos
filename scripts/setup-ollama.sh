#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" == Linux ]]; then
  command -v ollama >/dev/null || { echo 'Cài Ollama từ https://ollama.com/download/linux rồi chạy ollama serve.'; exit 1; }
  exec ollama pull qwen3:8b
fi
if [[ "$(uname -s)" != Darwin ]]; then
  echo 'Script này cài Ollama local trên macOS.'
  exit 1
fi
if ! command -v brew >/dev/null; then
  echo 'Cài Homebrew trước: https://brew.sh'
  exit 1
fi
if ! command -v ollama >/dev/null; then
  brew install ollama
fi
if ! curl --silent --fail --max-time 2 http://127.0.0.1:11434/api/tags >/dev/null; then
  brew services start ollama
fi
for _ in $(seq 1 60); do
  if curl --silent --fail --max-time 2 http://127.0.0.1:11434/api/tags >/dev/null; then break; fi
  sleep 1
done
curl --silent --fail --max-time 2 http://127.0.0.1:11434/api/tags >/dev/null || { echo 'Ollama service chưa khởi động; kiểm tra brew services list.'; exit 1; }
ollama pull qwen3:8b
echo 'Ollama local và qwen3:8b đã sẵn sàng. Không dùng cloud model.'
