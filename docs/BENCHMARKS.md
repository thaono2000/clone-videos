# M3 benchmark status

## Current measured results

Measured 2026-12-01 on a MacBook Pro with Apple M3 Pro, 14 CPU cores and 18 GB unified memory. After the user confirmed rights and consent, VoxCPM2 generated three Vietnamese candidate previews for `SPEAKER_00` in one worker/model load; reference audio and transcript audits passed for all three. MLX Whisper checked Vietnamese intelligibility and SpeechBrain ECAPA compared each preview. The best balanced diagnostic candidate scored 0.268 cosine, below the earlier 0.289 preview, so voice likeness is still unconfirmed and requires listening. The full episode remains in review with 61 medium-confidence and 27 low-confidence cues; no complete multi-speaker dubbed video has been exported.

| Stage | Device path | Wall time | CPU | Peak RAM | GPU utilization | Result |
|---|---|---:|---:|---:|---:|---|
| MLX Whisper ASR | MLX / Apple GPU | 8.58 s latest app-queue run on 9.57 s synthetic speech | Peak sampled worker: 88.8% CPU | Peak sampled worker: 841.6 MiB RSS | MLX GPU path verified; utilization not measured | Passed; 4 Chinese cues, using built-in macOS speech synthesis |
| Ollama Qwen3 8B translation | Ollama reported 100% GPU placement | 42.54 s earlier measured run; 53.31 s latest verification for 6 cues | Peak sampled process: 73.3% CPU (earlier run) | Peak sampled Ollama process: 5,025.5 MiB RSS (earlier run) | Placement confirmed; utilization not measured | Passed real local app queue; output SRT validated |
| Demucs separation | MPS | 4.05 s initial output; 3.38 s warm repeat; 3.75 s latest verification on 10 s synthetic tones | 1.80 s user + 0.83 s system CPU (initial output run) | Peak process RSS 781.9 MiB; macOS peak footprint 2,614 MiB | MPS selected; utilization not measured | Passed; both output tracks are 10 s |
| Pyannote Community-1 | MPS | Not separately measured; ran in the 113.46 s episode analysis | Not measured | Not measured | MPS selected; utilization not measured | Passed on a 435.33 s video; 2 speaker labels and 174 turns |
| SpeechBrain ECAPA | CPU | 11.46 s first model download + 2.71 s warm synthetic test; episode inference not separately timed | 2.16 CPU seconds (warm synthetic test) | Peak process RSS: 646.9 MiB (warm test) | CPU inference | Passed; embeddings generated for both episode speakers; natural-voice matching quality not evaluated |
| VoxCPM2 4-bit zero-shot | MLX / Apple GPU | 5.95 s warm; prior 168.83 s cold included model download/load | 3.09 s warm; 18.11 s cold | Peak RSS: 584 MiB warm; 1,104 MiB cold | MLX selected; utilization not measured | Synthesis only; this does not test voice cloning. |
| FFmpeg Studio export | CPU | 5.90 s for a 2 s generated fixture | Not measured | Not measured | Utilization not measured | Passed; output contains H.264 video, AAC audio and mov_text subtitles |
| `episode-01.mp4` app pipeline | MLX Whisper + Ollama Qwen3 8B + FFmpeg | 454 s (7 min 34 s) | Not measured | Not measured | Not measured | Passed; 137 original/translated cues; soft MP4 contains H.264, AAC and mov_text |
| `episode-01.mp4` fresh automatic analysis | Demucs MPS + Pyannote Community-1 exclusive turns + SpeechBrain CPU + MLX Whisper | 150.32 s from job creation to `needs_review` | Worker spot sample during Demucs: 69.8% CPU; not peak | Worker spot sample during Demucs: 1.54 GiB RSS; not peak | MPS/MLX selected; GPU utilization not measured | 435.33 s source; 3 speakers, 138 turns, 548 word timestamps; 78 cues aligned to words, 15 refined by neighboring word anchors, 44 retain existing timing. Of 137 cues, 49 are HIGH, 61 MEDIUM and 27 LOW, identical to the prior checkpoint. Fifteen reference candidates are available. New job remains in review; no full MP4 was generated. |
| `episode-01.mp4` single-voice dub | Demucs + macOS Linh + FFmpeg | Not measured; duration-fit retries were needed | Not measured | Not measured | Not measured | Passed; AAC track is non-silent and MLX Whisper recognized Vietnamese in an 8 s output excerpt; not voice-cloned |
| Short two-speaker clone/export | VoxCPM2 MLX 4-bit + FFmpeg; source/background from the consented episode | 9.99 s total; 9.06 s voice stage | 4.34 s Python CPU | 620,396,544 bytes worker RSS; 4,102,249,522 bytes Metal peak | Metal memory measured; GPU utilization not measured | Passed on a 4.50 s H.264/AAC MP4 with two approved profiles and two generated Vietnamese cues. MLX Whisper recognized both cues; this is not a human-rated voice-quality result. |
| Adaptive `SPEAKER_00` candidate batch | VoxCPM2 MLX 4-bit, then ECAPA CPU and MLX Whisper sequentially | 26.191 s initial VoxCPM2 worker; latest cached API call 9.76 s | 7.326 s initial Vox worker CPU | 662,519,808 bytes Vox worker RSS; 4,621,221,676 bytes Metal peak | Metal memory measured; GPU utilization not measured | Initial run generated 3 candidates in one model load; all reference audio/transcript audits passed. Cached repeats recorded 3 hits and 0 generations. Whisper transcript match was 69%, 94%, 91%; ECAPA cosine was 0.268, 0.053, 0.268 for c03, c04, c01. c01 ranked first at 83/100 diagnostic score. No naturalness score; listen before approval. |
| Full `episode-01.mp4` clone/export | All local engines | Not completed | Not measured | Not measured | MPS/Metal paths used; utilization not measured | 61 suggested mappings and 27 low-confidence cues still require review; no full-episode dub is claimed. |

## Reference-conditioned VoxCPM2 4-bit vs 8-bit

Measured 2026-12-02 on the same M3 Pro after both model weights were cached. Both runs used the same authorized 13.44-second `SPEAKER_00` reference, its verified transcript, the same short Vietnamese target, and three generations per model in separate workers. This isolates the quantization comparison but is too small to establish voice quality.

| Model | Warm model load | Mean generation (3 runs) | Process peak RSS | MLX Metal peak | ECAPA mean cosine | Whisper target wording |
|---|---:|---:|---:|---:|---:|---|
| VoxCPM2 4-bit | 2.834 s | 3.501 s | 830 MiB | 4.17 GiB | 0.303 | 1/3 aligned with intended wording |
| VoxCPM2 8-bit | 2.009 s | 3.806 s | 3.26 GiB | 5.39 GiB | 0.335 | 3/3 aligned with intended wording |

All six results were generated with `ref_audio` and `ref_text`; the benchmark records matching reference/transcript/target hashes for both workers. The first 8-bit model download happened before this warm comparison and is not included in its load time. ECAPA cosine is an uncalibrated cross-lingual diagnostic; Whisper is an automatic intelligibility check. Neither measures naturalness or proves that the clone sounds like the source. No human listening score was recorded, and GPU utilization was not measured. The sample suggests 8-bit used substantially more memory and was slightly slower in this run; three short generations are insufficient grounds to change the production default from 4-bit.

## Dubbing lab experiment

On 2026-12-02, the read-only diagnostic for job `bddd3b11-20e4-49b2-8360-545f118d4766` reported 137 cues: 49 HIGH, 61 MEDIUM and 27 LOW. Of the MEDIUM cues, 49 requested confirmation of a proposed speaker, 6 used a nearest-turn suggestion, 5 were bracketed by the same speaker, and 1 had temporal-plus-embedding support. Of the LOW cues, 16 had no diarized speech, 9 had low temporal coverage, 1 had possible speaker-change ambiguity, and 1 conflicted with word-aligned evidence. These are engine reasons, not accuracy measurements.

The separate speaker-first experiment took 43.2 seconds and produced 116 windows, 114 ASR segments, and 26 windows without recognized words. It found 55 of the 137 existing cues with less than 50% temporal overlap against experimental segments. These outputs remain unconfirmed, were not integrated with translation/export, and do not establish that dialogue was complete or mapped correctly. The original checkpoint and subtitles were left unchanged.

## Current consented episode clone checks

`episode-01.mp4` is 435.33 seconds. A fresh automatic-dub analysis job completed on 2026-12-02 in 150.32 seconds, from job creation through `needs_review`. The original SRT, translated SRT and source video were unchanged; the new aligned subtitle was stored in the job work directory. The translated SRT has 137 chronological cues. Pyannote Community-1 exclusive diarization was verified on the full audio and returned 3 speakers and 138 turns. MLX Whisper returned 548 word timestamps: 78 cues were aligned directly to words, 15 received neighboring-anchor timing refinement, and 44 retain their prior timing because no safe word match was available. Alignment marks 49 cues HIGH_CONFIDENCE, 61 MEDIUM_CONFIDENCE and 27 LOW_CONFIDENCE. These are engine confidence categories, not measured accuracy against human-labelled ground truth. The 27 LOW cues break down into 16 with no diarized speech, 9 with low temporal coverage, 1 possible speaker change/ambiguity, and 1 conflict between the original and word-aligned speaker evidence; the 61 MEDIUM cues include 49 proposed-speaker confirmations, 6 nearest-turn suggestions, 5 same-speaker bracket matches, and 1 temporal-plus-embedding agreement. They remain review work. The checkpoint exposes five reference candidates per speaker (15 total), with audio/VAD, transcript, overlap, clipping, noise and speech-rate checks. Best sample scores were 86/100 for `SPEAKER_00`, 88/100 for `SPEAKER_01` and 96/100 for `SPEAKER_02`. The fresh run produced the same 49/61/27 HIGH/MEDIUM/LOW distribution as the prior checkpoint (zero change in each category); a new job did not improve the confidence totals. The run stopped at speaker review: no clone preview or full episode export was generated, and the quality of the newly selected voice samples still needs human listening.

The candidate transcript pass found and fixed a key collision: every speaker's first sample was labeled `c00`, and the old result map keyed only on that ID, so the last speaker's Whisper transcript could be applied to all samples. Transcript keys now include speaker ID and candidate ID. A fresh local Whisper run returned distinct transcripts for the three samples, and the active review checkpoint now uses five independently transcribed candidates for each speaker.

Three earlier approved profile previews ran through the actual MLX VoxCPM2 4-bit model. Each generated one Vietnamese segment and recorded reference audio/transcript hashes, cache state, elapsed time, process CPU/RSS and MLX Metal memory. Their ECAPA cosine scores were 0.289 (`SPEAKER_00`), 0.670 (`SPEAKER_01`), and 0.605 (`SPEAKER_02`); two alternate `SPEAKER_00` samples previously scored 0.158 and 0.054. These cross-lingual scores are uncalibrated and do not replace listening.

The adaptive UI action then selected the three highest-scoring clean reference candidates for `SPEAKER_00` (c03, c04, c01) and cloned the same Vietnamese phrase with one VoxCPM2 load. The initial run had no cache hits; cached repeat API calls took 11.28 seconds and 9.76 seconds, hit all three cached clones, and did not regenerate audio. `ref_audio` and exact `ref_text` audits passed for all three. MLX Whisper heard c03 as “Xin chào để đây là câu thời rộng tin viên” (69% character match), c04 as “Xin chào, đây là câu thử dọng tiếng Việt” (94%), and c01 as “Xin chào, đây là câu thư giọc tiếng Việt” (91%). ECAPA cosine was 0.268, 0.053 and 0.268 respectively. The displayed diagnostic score combines reference quality, transcript match, and ECAPA evidence; c01 ranks first at 83/100, but the metric is uncalibrated and does not assess naturalness. c04's higher transcript match did not outweigh its weak speaker similarity. `SPEAKER_00` likeness remains unconfirmed.

A real 4.50-second excerpt was then rendered from the consented episode. It used the mapped `SPEAKER_01` and `SPEAKER_02` profiles, one cue per voice, and the Demucs no-vocals background. Sidecar hashes confirm the exact reference audio and transcript reached VoxCPM2 for both profiles. The MP4 has H.264 video (1080×1920), AAC stereo audio, and 4.50-second duration. Local MLX Whisper recognized “Tháo hết à?” (without the tone mark on “Tháo”) and “Cậu lớn rồi”. Playwright Chromium decoded and played the excerpt to its end with no media error. The generated excerpt is at `dub-test-output/episode-01-multispeaker-short-test.mp4`. No person has rated the sound by listening, and this short excerpt does not verify the full 435-second dub.

| Profile preview | Wall time | Python CPU | Peak Python RSS | MLX Metal peak | ECAPA cosine | ref audio/text audit |
|---|---:|---:|---:|---:|---:|---|
| `SPEAKER_00` | 8.416 s | 3.809 s | 0.79 GiB | 3.64 GiB | 0.289 | Both passed |
| `SPEAKER_01` | 6.010 s | 3.088 s | 2.33 GiB | 3.85 GiB | 0.670 | Both passed |
| `SPEAKER_02` | 5.960 s | 3.035 s | 2.40 GiB | 4.17 GiB | 0.605 | Both passed |

These are worker process measurements for 12-second padded preview tracks, not whole-system memory use or GPU utilization. The Metal figure is peak allocated MLX memory, not GPU busy percentage. Full-video generation time and RAM are still unmeasured.

An earlier single-voice artifact used the local macOS Linh voice, Demucs background separation and FFmpeg mixing. It is retained outside the video library at `.download-state/legacy-output/episode-01.studio-dub-linh.mp4`; it is not the multi-speaker result and is not presented as voice cloning.

Playwright CLI opened and sought all 10 downloaded episodes in Chromium; all reported video dimensions and decoded frames. FFmpeg fully decoded video and audio for all 10 with no errors. Both the soft-subtitle and dubbed `episode-01` MP4s played in the browser; subtitle endpoints returned HTTP 200.

The six-cue Qwen CPU/RSS sample used `ps` polling while the application queue ran. An earlier Qwen+Demucs smoke-test chain completed in 47.41 s before Whisper, ECAPA and FFmpeg were added. The Qwen test includes application startup/queue overhead and model load state may vary between runs. Ollama RSS is for its largest single process, not total unified memory. Whisper RSS/CPU were sampled from its Python worker; ECAPA and VoxCPM2 CPU time and peak RSS came from Python process resource counters. These do not include all system-wide unified-memory use. `ollama ps` showed `100% GPU`, which reports model placement, not GPU utilization. The Demucs sample is a synthetic tone mix generated locally; `/usr/bin/time -l` reports process RSS/footprint, not whole-system memory pressure. Whisper and ECAPA use synthetic speech produced by macOS's built-in voice. These stage measurements are not an end-to-end dubbing benchmark.

## Verification performed

- `npm test` after the dubbing lab changes: 66 tests; 59 passed, 7 Chromium tests skipped by default, no failures.
- `npm run test:python`: 19 tests passed.
- `VDL_BROWSER_TEST=1 node --test test/browser.test.js`: 7 Chromium tests passed.
- Python compilation and `node --check src/profile-matching.js` passed; `git diff --check` reported no whitespace errors.
- `npm run check:ai`: MLX Whisper, Ollama/Qwen3, Demucs, Pyannote, SpeechBrain/ECAPA, VoxCPM2 and FFmpeg report installed/runtime-ready/inference-verified on this Mac.
- The new read-only diagnostic and speaker-first tools ran on the current episode checkpoint; a real 4-bit/8-bit reference-conditioned VoxCPM2 comparison ran with three generations per model. See the dated sections above for measured results and limits.
- `npm run test:ai-local`: real Qwen3 8B translation through the application queue, Demucs MPS separation, MLX Whisper ASR through the application queue, SpeechBrain ECAPA embedding, and Studio soft-subtitle MP4 export all passed with locally generated fixtures.
- Real `VoxCPM2.generate()` inference ran on three approved references. Runtime sidecars confirmed `ref_audio` and `ref_text` were passed for each; SpeechBrain ECAPA diagnostics were calculated from generated previews.
- JavaScript syntax checks and Python `compileall` passed.
- Pyannote, ECAPA, word-timestamp Whisper, candidate transcription, and reference-conditioned VoxCPM2 have run locally on the authorized episode. A two-speaker video excerpt was exported and checked with FFprobe and local Whisper. Voice likeness remains inconclusive for `SPEAKER_00`; 61 suggestions and 27 low-confidence cues block a full export until reviewed. ECAPA scores are diagnostic only and do not prove voice consistency on natural speech.

The automation defaults to one AI job at a time. Translation unloads Ollama before later stages; Pyannote and ECAPA run sequentially; VoxCPM2 loads once per synthesis worker. This is a memory-control policy, not a performance result.

## Reproducible measurement protocol

1. Use a short video you own or have explicit permission to process, with at least two speakers and consent for voice cloning. Put it in a dedicated series folder and do not use the repository's example episodes as a test set without permission.
2. Accept Pyannote Community-1 terms, run `hf auth login`, finish `npm run setup:all`, and run `npm run check:ai`. Record the model cache and inference state before the run.
   For the real but non-cloning translation and separation smoke tests, run `npm run test:ai-local`; it uses six synthetic dialogue lines for Qwen and a generated tone mix for Demucs.
3. Restart the local app, use the automatic multi-speaker flow, review every sample/profile, then continue. Capture each stage's start/end from the queue and the app logs; keep video duration, speaker count, cue count and model versions with the results.
4. Record CPU and resident memory for Node and each Python worker during the job using Activity Monitor or `ps`; Apple unified-memory pressure is more meaningful than summing process RSS. To capture Apple GPU power/utilization, use macOS `powermetrics` with the required local administrator authorization. Do not infer GPU activity from an MLX import.
5. Repeat each stage at least three times after the first model download. Report cold-start separately from warm-cache time. Record peak system memory pressure, failure stage, output duration and audible timing/voice-consistency review.

Suggested observation commands:

```bash
ps -Ao pid,ppid,%cpu,rss,comm | sort -k3 -nr | head -20
system_profiler SPHardwareDataType SPDisplaysDataType
```

Do not label setup, import checks, or mocked tests as inference benchmarks. Update the table with measured values only after real sample processing.
