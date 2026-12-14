# Hybrid migration

The existing UI, SQLite data, review/consent gates and Node routes stay authoritative. The Rust core is a loopback streaming reverse proxy and process launcher, not yet a full backend port. The Tauri window is a development shell (no remote IPC capabilities, no installer or model bundling). Run from repository root.

## AI worker and CPU fitting

    npm run web:warm

This retains one model between consecutive approved multi-speaker generation jobs. It is experimental on 18 GB unified memory: the resident VoxCPM model can coexist with the post-clone Whisper model. If memory pressure occurs, use the safe command:

    STUDIO_PERSISTENT_VOICE=1 npm run web

This releases the worker before Whisper and other AI jobs. Default npm run web uses the existing one-shot worker. STUDIO_VOICE_IDLE_MS defaults to 60000, bounded to 1-600 seconds. STUDIO_FIT_WORKERS defaults to 2, bounded to 1-4. CPU fitting overlaps TTS. The GPU runs one TTS request at a time. Keep consent and output checks enabled. Cache deduplication remains active.

## Native VoxCPM2 benchmark

Build upstream https://github.com/mii-nipah/voxcpm-rs (record the commit used), using cargo build --release --example clone --no-default-features --features wgpu. Download compatible upstream OpenBMB VoxCPM2 weights separately. Use an authorized reference and exact transcript:

    npm run dub:benchmark:native -- --binary /absolute/path/to/clone --model-dir /path/to/VoxCPM2 --reference /path/to/ref.wav --transcript-file ref.txt --target-file target.txt --out native-result --authorized

The example is run in combined conditioning mode with seven steps. Compare cold wall-time and output quality separately from warm inference; native is not enabled for production. On M3/18 GB, WGPU F32 may require substantially more memory than MLX 4-bit. No native speedup has been measured.

## Rust and desktop development

    cargo run --release --manifest-path native/core/Cargo.toml

This starts Node on 4174 and exposes the gateway on 4173. Stop any existing studio before launching it. In another terminal:

    cargo run --manifest-path native/desktop/Cargo.toml

This opens the existing UI in a native Tauri window; start the gateway first. Both prototypes require build/test and API parity verification. The desktop is not a standalone bundled release. Full backend migration needs native job/storage/download implementations, a schema migration plan, API contract tests, cancellation/shutdown parity, and installer testing. Do not run two services on the same SQLite root.

A shared CPU pool normalizes and fits generated clips while MLX works on the next cue. It defaults to two workers with four outstanding jobs. Mono 48 kHz PCM16 WAVs are validated and used directly. All worker errors propagate before mixing.

## Bounded episode rendering and post-clone cache

From the repository root after building the optional Rust mixer:

    STUDIO_RUST_MIXER="$PWD/native/audio-mixer/target/release/studio-audio-mixer" STUDIO_PARALLEL_EPISODES=1 STUDIO_VERIFY_ASR_CACHE=1 STUDIO_PERSISTENT_VOICE=1 npm run web

The opt-in render lane releases the AI job only after TTS and post-clone verification finish, allowing the next queued episode to start while FFmpeg muxes/decodes the prior episode. At most one handed-off renderer is tracked; when that lane is occupied the next job retains its AI slot through rendering. No concurrent GPU inference is introduced. Cancel, close and profile revocation track both lanes. Default execution remains sequential. Test on local hardware before enabling for production.

The optional per-job post-clone ASR cache keys the exact 16 kHz PCM window and a pinned local Whisper snapshot plus MLX runtime versions. Expected text is always rescored; short/overlap checks and strict review are unchanged. Without a resolvable snapshot only in-process deduplication is used. Empty or failed inference is never cached. Cache files in the private job directory are not source artifacts. Disable persistent QA caching by unsetting STUDIO_VERIFY_ASR_CACHE. The cache improves repeated exports, not unique cold inference.

## Measuring exports

`npm run web:fast` enables episode handoff, exact ASR caching and reference reuse in a single command. It keeps TTS generation serial and releases the model before Whisper by default. There is no requirement to build Rust. A process started with `npm run web` uses the default audio improvements without those three flags.

| Setting | Effect |
| --- | --- |
| `STUDIO_NUMPY_MIXER=0` | Use the scalar Python mixer for comparison. An explicit `STUDIO_RUST_MIXER` takes precedence. |
| `STUDIO_REFERENCE_CACHE=1` | Reuse at most 16 VAE reference tensors for one job and one model group. The adapter calls the audited internal `_encode_wav` hook of mlx-audio 0.6.8 VoxCPM2. Other implementations use ordinary generation. |
| `STUDIO_VOXCPM_COMPILE=1` | Experimental model compilation on load, with separate PCM cache keys. First-use compilation and memory costs require measurement on the target Mac. |
| `STUDIO_VERIFY_BATCH_SIZE=2` | Experimental Whisper QA batches, bounded to 1–4. Default 1. Each cue has a separate input. The pinned 0.4.3 decoder handles simple first-pass results. Uncertain, complex or unsupported cases use normal per-cue transcription. Cache files are separate by batch size. |

Reference reuse is keyed by profile, reference file path and content hash, transcript, model, generation parameters, padding and trimming. The adapter never replaces methods on the resident model. The pinned VoxCPM2 reference-only mode accepts `ref_text` for compatibility and encodes the reference audio. Passing that argument does not establish that the model conditions on the transcript. Cache-only jobs report zero generation calls.

Run `npm run dub:benchmark:audio` with the default mixer and with the Rust binary to compare WAV hashes. The test uses repeated 435.329-second synthetic timelines with 111 prefilled cues. It excludes AI generation, ASR and MP4 encoding. The only media it creates are temporary tones and tracks. Use the same FFmpeg version when comparing hashes.

For production measurements, keep the same three authorized episodes, reviewed cues, models, profiles and checks. Use isolated workspaces for cold and warm runs. Keep production caches intact. Check actual output quality and the post-clone reports alongside elapsed time. To read results from a specific database, run:

    npm run dub:timings -- --db /path/to/.download-state/studio.sqlite --count 3

The command reads the latest completed multi-speaker job checkpoints. Use `--batch ID` to restrict the selection. Re-exporting a job updates its checkpoint, so capture each measurement before the next trial. The report omits media paths, reference audio and dialogue. The span includes gaps between job exports. Active time is the union of their export intervals. The stage `generation_and_cache` includes backpressure while fitting overlaps synthesis. `fit_and_fade` in `stage_seconds` measures time waiting for the last pending workers. `cpu_task_seconds` sums worker durations and can exceed elapsed time. Each model's `synthesis_rtf` is synthesis time including WAV writing divided by the audio seconds it actually generated.

Use the two experimental settings one at a time. Neither is enabled by `web:fast`. This release retains the Node API and Python MLX backend. Native VoxCPM and tensor batching for TTS still require independent quality and hardware benchmarks.
