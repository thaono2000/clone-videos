# Optional native audio mixer

This first migration step replaces only the final Python PCM timeline mixing loop, not VoxCPM2 inference or FFmpeg. The default is the existing Python mixer. No AI settings, consent checks, subtitle review checks, or final verification are disabled.

Build and run parity tests from the repo root (Rust >= 1.77):

    cargo test --locked --manifest-path native/audio-mixer/Cargo.toml
    cargo build --release --locked --manifest-path native/audio-mixer/Cargo.toml
    STUDIO_RUST_MIXER="$PWD/native/audio-mixer/target/release/studio-audio-mixer" python3.12 -m unittest discover -s test -p test_create_dub_audio.py

Start the existing web application with the opt-in mixer:

    STUDIO_RUST_MIXER="$PWD/native/audio-mixer/target/release/studio-audio-mixer" npm run web

Unset STUDIO_RUST_MIXER to return to the Python reference. If native mixing fails, the job fails instead of silently publishing a partial track. The binary is a local trusted executable.

## Benchmark

Use identical reviewed cues, speaker profiles, inference settings, input and background track. Compare the existing Python mixer and Rust mixer with the same warmed voice cache, then measure a cold-cache run separately. Use distinct outputs; do not clear production caches. Read voice.metrics.json / checkpoint benchmark: stage_seconds, mixer_backend, model_metrics (synthesis and normalization), voiceSynthesisElapsedSeconds, postCloneVerificationElapsedSeconds, muxElapsedSeconds, fullDecodeElapsedSeconds. Compare wall time and PCM parity, and keep post-clone ASR and full decode enabled.

Native mixing writes an intermediate binary manifest; its cost is included in stage_seconds.mix. No improvement in GPU inference time is claimed. WAV output is limited to classic RIFF size (approximately 4 GiB), matching the existing WAV format.

Python also reuses reference audio hashes per job, avoids redundant copies of normalized cached WAVs and deduplicates identical cache keys generated within a model group. Voice cache keys remain unchanged. For subsequent work, prioritize cross-episode model lifetime and GPU inference after measuring real workloads on Apple Silicon.
