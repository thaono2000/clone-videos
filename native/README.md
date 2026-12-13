# Hybrid migration

The existing UI, SQLite data, review/consent gates and Node routes stay authoritative. The Rust core is a loopback streaming reverse proxy and process launcher, not yet a full backend port. The Tauri window is a development shell (no remote IPC capabilities, no installer or model bundling). Run from repository root.

## AI worker and CPU fitting

    npm run web:warm

This retains one model between consecutive approved multi-speaker generation jobs. It is experimental on 18 GB unified memory: the resident VoxCPM model can coexist with the post-clone Whisper model. If memory pressure occurs, use the safe command:

    STUDIO_PERSISTENT_VOICE=1 npm run web

This releases the worker before Whisper and other AI jobs. Default npm run web uses the existing one-shot worker. STUDIO_VOICE_IDLE_MS defaults to 60000, bounded to 1-600 seconds. STUDIO_FIT_WORKERS defaults to 2, bounded to 1-4. Only CPU fitting is parallel; GPU inference remains serialized. Keep consent and output checks enabled. Cache deduplication remains active. No undocumented prompt-feature API is assumed.

## Native VoxCPM2 benchmark

Build upstream https://github.com/mii-nipah/voxcpm-rs (record the commit used), using cargo build --release --example clone --no-default-features --features wgpu. Download compatible upstream OpenBMB VoxCPM2 weights separately. Use an authorized reference and exact transcript:

    npm run dub:benchmark:native -- --binary /absolute/path/to/clone --model-dir /path/to/VoxCPM2 --reference /path/to/ref.wav --transcript-file ref.txt --target-file target.txt --out native-result --authorized

The example is run in combined conditioning mode with seven steps. Compare cold wall-time and output quality separately from warm inference; native is not enabled for production. On M3/18 GB, WGPU F32 may require substantially more memory than MLX 4-bit. No native speedup has been measured.

## Rust and desktop development

    cargo run --release --manifest-path native/core/Cargo.toml

This starts Node on 4174 and exposes the gateway on 4173. Stop any existing studio before launching it. In another terminal:

    cargo run --manifest-path native/desktop/Cargo.toml

This opens the existing UI in a native Tauri window; start the gateway first. Both prototypes require build/test and API parity verification. The desktop is not a standalone bundled release. Full backend migration needs native job/storage/download implementations, a schema migration plan, API contract tests, cancellation/shutdown parity, and installer testing. Do not run two services on the same SQLite root.

CPU normalization overlaps GPU inference using a bounded two-thread pool (up to four outstanding results); all futures are checked before fitting. Metrics sum CPU normalization task wall times and therefore are not additive to inference wall time.

## Bounded episode rendering and post-clone cache

From the repository root after building the optional Rust mixer:

    STUDIO_RUST_MIXER="$PWD/native/audio-mixer/target/release/studio-audio-mixer" STUDIO_PARALLEL_EPISODES=1 STUDIO_VERIFY_ASR_CACHE=1 STUDIO_PERSISTENT_VOICE=1 npm run web

The opt-in render lane releases the AI job only after TTS and post-clone verification finish, allowing the next queued episode to start while FFmpeg muxes/decodes the prior episode. At most one handed-off renderer is tracked; when that lane is occupied the next job retains its AI slot through rendering. No concurrent GPU inference is introduced. Cancel, close and profile revocation track both lanes. Default execution remains sequential. Test on local hardware before enabling for production.

The optional per-job post-clone ASR cache keys the exact 16 kHz PCM window and a pinned local Whisper snapshot plus MLX runtime versions. Expected text is always rescored; short/overlap checks and strict review are unchanged. Without a resolvable snapshot only in-process deduplication is used. Empty or failed inference is never cached. Cache files in the private job directory are not source artifacts. Disable persistent QA caching by unsetting STUDIO_VERIFY_ASR_CACHE. The cache improves repeated exports, not unique cold inference.

These changes do not implement native VoxCPM inference, batch generation, reference-feature caching, a replacement Rust API/database, or a bundled desktop release. Measure real cold and warm three-episode wall times, quality and peak memory before claiming a speedup. The existing native benchmark remains experimental.
