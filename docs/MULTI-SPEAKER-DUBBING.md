# Automatic multi-speaker dubbing

## Processing stages

```text
Video + source SRT (or MLX Whisper)
    → FFmpeg extracts source audio
    → Demucs separates vocals and no-vocals background
    → Pyannote Community-1 returns regular and exclusive speaker turns, overlap and timestamps
    → MLX Whisper word timestamps align each source caption to speech and refine cue timing
    → clean, non-overlapping 5–15 second windows are scored per speaker; up to five candidates are retained
    → MLX Whisper transcribes each candidate using a speaker-scoped candidate key
    → SpeechBrain ECAPA computes per-speaker embeddings on CPU
    → Ollama Qwen3 translates and shortens dialogue for cue duration
    → timeline marks high confidence, suggested and low confidence speaker mappings
    → human reviews samples, mappings and timeline (required consent gate)
    → VoxCPM2 MLX 4-bit generates uncached cue audio per approved profile
    → timestamped/crossfaded voice track + Demucs background + original video
```

The Node SQLite queue runs one AI job at a time. Candidate, profile and single-cue voice previews use a shared lock: they are serialized against each other, and a preview is rejected while another queued AI job is active. Python runs each model stage in a child process; Pyannote and ECAPA use sequential stages, and Ollama is asked to unload after a translation operation. VoxCPM2 is loaded once for a generation run, then reused for all its dialogue cues. Extracted audio, Demucs stems, diarization JSON and reference clips live under `.download-state/dubbing/jobs/<job-id>` while analysis/review is active, so retry can reuse completed intermediate files. Source/translated SRT files stay beside the video; the SQLite checkpoint holds word-aligned review cues, confidence evidence, reference candidates and assignments.

## Review and consent

- Content-processing authorization is required to enqueue analysis. Voice-cloning consent is required when approving each speaker profile and again before generation.
- Analysis can run without cloning consent and stops at `needs_review`. Nothing is cloned before the user listens to each reference, confirms permission for that voice, approves a profile, and continues the job.
- An unclear cue or overlapping speakers stay unmapped for manual timeline editing.
- High confidence cues can proceed automatically. Medium confidence cues show a proposed speaker and reason, and need explicit confirmation. Low confidence or overlapping cues require review; confidence thresholds are configurable with `STUDIO_SPEAKER_HIGH_THRESHOLD`, `STUDIO_SPEAKER_MEDIUM_THRESHOLD`, `STUDIO_SPEAKER_EMBEDDING_THRESHOLD` and `STUDIO_SPEAKER_EMBEDDING_MARGIN`.
- ECAPA similarity is only a suggestion. Speaker labels are local to one video and are never treated as cross-episode identity by themselves.
- Low-quality samples need explicit acknowledgement. Missing clean samples cannot be auto-cloned.
- For a speaker with multiple clean candidates, the review UI can generate up to three Vietnamese previews in one VoxCPM2 worker load, then run batched ECAPA comparison and Vietnamese Whisper transcription sequentially. The suggested ranking combines reference quality, transcript match, and ECAPA; it is diagnostic and uncalibrated, so listening remains required. Candidates with quality warnings are skipped unless the user confirms hearing and accepting them.
- Revoke deletes the profile reference audio, voice cache entries and preview audio and unassigns the profile. Existing videos remain untouched.
- The video source file is never written to. The output is a separate `.studio-dub.mp4`.

## SQLite migration

`studio.sqlite` migration version 2 adds:

- `studio_jobs.stage` and `studio_jobs.checkpoint` for stage visibility and resumable review state.
- `voice_profiles` keyed by a stable profile UUID, with series/speaker IDs, optional character name, reference path/transcript, ECAPA embedding, quality, consent, and timestamps.
- `studio_speaker_assignments` scoped to a media item and series; uncertain matches remain `needs_review`.
- `studio_engine_checks` to record an engine only after a successful inference/use.

The existing job table, manual one-speaker workflow, video library and original files are retained.

## Synchronization behavior

- Subtitle cue start/end times define segment placement. The generated track is a full-duration stereo WAV with silence between dialogue cues.
- Each segment receives short edge fades; overlapping segments are mixed with headroom.
- If speech is longer than its cue, VoxCPM2 output is sped up only to 1.5×. Longer mismatches fail with a request to shorten the translation; the translation prompt already receives cue duration and a soft character budget.
- Final mix preserves Demucs `no_vocals` background under the new voice, applies loudness normalization and a true-peak limiter, and copies the original video stream.
- Regenerating one cue uses profile/text keyed cache for all unchanged dialogue, then atomically replaces the old dubbed output after validation.
- After successful video creation, the large temporary source/vocal stems and synthesized voice track are removed. The no-vocals background and selected speaker review clips remain so later cue regeneration and review can work.

## Runtime state

`npm run check:ai` and the UI report four different facts: package installed, model files cached, basic runtime usable, and inference verified by a successful application task. Package import alone is not `READY`. On this M3 Mac, exclusive Community-1 diarization ran on a 435.33-second episode and matched Whisper's 548 word timestamps to 137 translated cues: 54 high-confidence, 57 medium-confidence and 26 low-confidence. Five candidate samples per speaker are present for review. A 4.50-second MP4 excerpt was generated with two approved profiles, actual VoxCPM2 reference conditioning, background audio and FFmpeg mux; FFprobe and local Whisper checked its streams and Vietnamese dialogue. The full episode still requires human mapping review and has not been exported. An adaptive batch ran three clean `SPEAKER_00` candidates through one VoxCPM2 worker load, then ECAPA and Vietnamese Whisper sequentially. Best candidate similarity was 0.268, below the earlier 0.289 preview; the speaker likeness therefore remains inconclusive. Gated Community-1 weights require accepted Hugging Face terms and local `hf auth login`; those steps are complete on this machine. Whisper, Demucs, ECAPA and VoxCPM2 weights download lazily when first used; Qwen3 8B is pulled by setup.

## Known limits

- Pyannote Community-1 is gated. Setup can install packages without being able to fetch or run its weights until a local Hugging Face account accepts the model terms. The current machine has the model cached and has completed MPS inference.
- The analyzer retains up to five diverse candidate samples per speaker. It scores duration, Pyannote speech coverage, overlap exclusion, clipping, non-speech noise estimate, transcript language, speech-rate plausibility, and transcript/VAD duration compatibility. Candidate transcript cache keys contain both speaker ID and candidate ID, because candidate IDs such as `c00` repeat across speakers. No score guarantees voice likeness; listen before approval.
- The UI intentionally requires review before cloning. A fully hands-off unattended clone is not enabled because wrong-speaker mapping could clone the wrong person.
- Cross-episode matching is limited to embeddings in the same folder-derived series. It suggests similarity but never automatically assigns it. Put episodes of one series in one folder.
- Translation quality and timing remain model-dependent. A character may speak more slowly, pause, or overlap in ways subtitles cannot describe.
- In pinned `mlx-audio==0.6.8`, `generate()` accepts and consumes both `ref_audio` and `ref_text` in its voice-cloning branch. The application audits the reference file and transcript hashes and uses both as part of the audio cache key. The ECAPA preview comparison is a cross-lingual diagnostic; no similarity threshold has been validated as a pass/fail rule.
- When the user explicitly selects macOS synthetic speech, every dialogue cue uses the same system voice and the UI labels the result as not cloned. Clone failures never switch engines automatically.
- The manual single-speaker flow remains available and still uses user-supplied reference audio and transcript.
