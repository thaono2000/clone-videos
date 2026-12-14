# M3 benchmark status

## Baseline measurements before hybrid integration

These are historical measurements from 2026-12-01 and earlier runs on a MacBook Pro with Apple M3 Pro, 14 CPU cores and 18 GB unified memory. The more recent integrated hybrid alignment and production-worker results are recorded near the end of this document. The earlier three-candidate `SPEAKER_00` run scored at most 0.268 ECAPA cosine and did not establish voice likeness; listening was still required. No full multi-speaker dubbed episode has been exported.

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

## Prior subtitle-first episode analysis (before hybrid integration)

This section preserves the subtitle-first baseline from before hybrid evidence was integrated. Its 49/61/27 HIGH/MEDIUM/LOW distribution and old sample scores are historical and are superseded by the fresh hybrid run below. The source SRT, translated SRT and video were unchanged during that baseline run; its aligned subtitle was stored in that job's work directory. Those confidence labels were not measured against human-labelled ground truth, and the run did not produce a full episode export.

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

## Production worker: mixed 4-bit/8-bit reference-conditioned run

On 2026-12-02, the production `create_dub_audio.py` worker generated four Vietnamese cues from one consented `SPEAKER_00` profile: two on VoxCPM2 4-bit and two on 8-bit, in one process with sequential model loading. Both paths passed the runtime audit that the approved reference audio and exact transcript were supplied to VoxCPM2. The first run exposed an FFmpeg cache-temp filename without a `.wav` suffix; that production path has been fixed and the rerun produced all four cues.

| Production worker measurement | 4-bit | 8-bit |
|---|---:|---:|
| Generated cues | 2 | 2 |
| Model load | 2.25 s | 1.36 s |
| Generation time | 10.36 s | 13.40 s |
| MLX Metal peak allocation | 5.30 GiB | 6.22 GiB |
| ECAPA cosine mean to the reference | 0.669 | 0.624 |
| Whisper Vietnamese text match | 2/2 | 2/2 |

The combined worker took 27.97 s, used 3.47 GiB peak Python RSS and reported 6.22 GiB peak MLX Metal allocation. This is four short generations, not a human listening score or a naturalness/identity benchmark. The single run is not enough to call 4-bit universally better; it supports keeping 4-bit as the default while requiring review before selecting Quality/8-bit. These measurements do not report whole-system memory pressure or GPU utilization. The temporary audio and manifests remain outside the repository.

The production path now applies selectable Fast (4-bit), Quality (8-bit) and Adaptive (4-bit by default) modes. Cache identity includes model, reference audio hash, reference transcript and generation parameters. Models are grouped and run one at a time. When the local-series library has at least two approved, quality-scored profiles with the same user-entered character name, their ECAPA centroid is shown as an unconfirmed review suggestion. No speaker mapping is automatically accepted by the centroid.

## Fresh hybrid alignment and production mux check

On 2026-12-02, the integrated production analysis ran against a fresh episode job after the hybrid changes. It reused the episode's existing source and translated SRT files as inputs and wrote the aligned copy only inside the new job checkpoint. The 137-cue timeline classified 49 HIGH, 62 MEDIUM and 26 LOW. Hybrid Whisper re-transcribed all 25 cues originally marked `no_diarized_speech` (16) or `low_temporal_coverage` (9) on both original audio and Demucs vocals (50 track runs). One targeted cue produced a safe word-level alignment. VAD ran on 86 review cues; 51 cues had enough duration for source/vocals ECAPA, including 41 of the 62 MEDIUM suggestions. The other 21 MEDIUM cues were too short for useful ECAPA segments. No hybrid cue was auto-confirmed, no HIGH threshold was reduced, and MEDIUM/LOW cues still require listening and confirmation. The one-cue difference from the earlier 49/61/27 tally is a confidence category change, not an accuracy claim. No manually labeled ground truth was available, so alignment accuracy has not been measured.

The production audio worker then generated four longer Vietnamese sentences using the same licensed `SPEAKER_00` reference, with two segments per model. Whisper matched all four targets; ECAPA cosine was 0.690 and 0.647 for 4-bit and 0.591 and 0.656 for 8-bit. A 36-second preview was mixed with the actual Demucs background from the episode. FFprobe found H.264 video and AAC audio at 36.04 seconds, and FFmpeg decoded the entire file without errors. This preview uses one profile repeatedly and is a mux/inference check, not a full episode or multi-character listening acceptance. It remains in `/tmp`; neither it nor its audio/reference data is part of this repository.

## Regression after production integration

- `npm test`: 75 tests, 66 passed, 9 Chromium tests skipped by default, no failures.
- `npm run test:python`: 24 passed.
- `VDL_BROWSER_TEST=1 node --test test/browser.test.js`: 9 passed.
- `npm run test:ai-local`: local Qwen3, Demucs MPS, Whisper, ECAPA and FFmpeg checks passed.
- `npm run check:ai`: default engines and optional VoxCPM2 8-bit all report installed, downloaded, runtime-ready and inference-verified.
- Direct production-worker A/B: 4-bit and 8-bit both generated reference-conditioned output; actual results and limits are above.

A complete episode was intentionally not exported: 62 MEDIUM and 26 LOW cues remain unconfirmed, and no one has listened to score the generated clone samples. The service's review gate prevents those cues from being silently accepted.

## Manual speaker ground truth

The review page now keeps the model's original speaker proposal and confidence band separate from human labels. Each cue can be labeled as one speaker, overlap, no speech, unclear, or a speaker outside the detected list. HIGH cues are also eligible for review. A human-confirmed `no_speech` cue does not invoke voice generation. Ground-truth JSON export stays disabled until every cue is marked reviewed and every single-speaker label has a selected speaker ID. Reported accuracy is exact speaker-ID agreement on those single-speaker cues; overlap, no-speech and unclear labels are counted separately. Missing model predictions count as disagreements. This workflow passed a Chromium fixture test and SQLite persistence tests. The real episode checkpoint currently has **0/137** manually reviewed cues; no accuracy result is claimed until the user reviews it.

## ASR and translation fix: fresh episode 1 run

On 2026-12-04, a byte-for-byte test copy of episode 1 was processed as a new job (`d3cad060-ccd9-4ae1-b738-eaa2b8123d43`). The source video, prior subtitles, old dub and old checkpoint were preserved and were not used as transcription inputs. The test copy is 435.329 seconds, H.264 video with AAC stereo audio at 44.1 kHz. The host was verified as a MacBook Pro with Apple M3 Pro and 18 GB memory.

The fresh local pipeline completed ASR, Demucs, Pyannote, ECAPA, hybrid evidence and Qwen3 translation in 713.826 seconds. It produced 111 source cues and 111 translated cues. Cue order, IDs and timestamps match across those two SRTs (111/111); no subtitle intervals overlap. This proves file pairing, not transcript accuracy.

The quality report flags 4 repeated ASR cues, 27 Vietnamese cues above the heuristic 5 whitespace-units/second limit, 24 proposed timestamp moves over 1.5 seconds, and 4 ordering/overlap timing proposals. The conservative guard kept those 28 risky timing proposals at their original timestamps. Targeted Whisper on source and Demucs vocals, plus word-level timestamps, independently supports several large shifts (roughly 2–11 seconds), but line segmentation and text are still ambiguous in parts of the 233–242 second scene. Four repeated “看够了” cues are not confirmed by the independent context pass. These items need listening review before changing the aligned SRT or exporting speech.

A second Qwen3:8b local translation pass produced a separate review draft for all 111 cues. It changed 89 strings; 32 cues exceeded the same 5-units/second heuristic when evaluated against the current, not-yet-confirmed timings. The draft fixes the mixed English word in cue 31 but still has lines that need language/context review. It was not adopted as the production Vietnamese SRT and was not sent to voice generation.

The hybrid alignment is HIGH 27, MEDIUM 27, LOW 57; 15 cues have no speaker assignment. Hybrid evidence auto-confirmed 0 cues. Speaker embeddings matched the three prior approved voice profiles at cosine scores 0.9984, 0.9995 and 0.9976. The corresponding profiles are exposed on this test job as **needs-review suggestions**, not accepted speaker assignments. These similarity scores are not a human identity or voice-quality score.

The test job has not generated any clone audio or MP4: review is still required. Therefore there is no `voice.wav.metrics.json`, no output FFprobe result, and no full-file FFmpeg decode result for this run. Peak process/system RAM, CPU, Metal allocation and GPU utilization were not recorded during the 713.826-second pipeline; no performance values are inferred from model placement or a later spot check. No ground-truth labels or measured speaker accuracy are available.

Artifacts for local review, including fresh SRTs, quality report, targeted ASR results and source/vocals WAV clips, are under the ignored `asr-translation-fix-test/` directory. None of those media, transcripts, audio samples, checkpoints or local database changes belong in a source commit.

Regression after applying the ASR/translation fix:

- `node --test test/subtitle-quality.test.js`: 9 passed.
- `npm test`: 81 passed, 9 skipped by default, 0 failed.
- `npm run test:python`: 24 passed, 0 failed.
- `VDL_BROWSER_TEST=1 node --test test/browser.test.js`: 9 passed, 0 failed.
- `npm run check:ai`: local engines reported installed, model-downloaded, runtime-ready and inference-verified.

## Episode-quality v2 selective review and local visual ASD

After applying the v2 patch, the read-only episode audit compared the old 137-cue SRT with the fresh 111-cue SRT. It found 66 old cues with text/time candidates, 43 with low temporal coverage and 28 changed-text cases; the net count difference is −26. These are review categories, not evidence that 26 spoken lines were deleted. Source and translated SRTs still pair 111/111 by ID/order/timestamp with no interval overlap. The job has 52 pending transcript/translation/timing reviews, 15 unmapped speaker cues, 28 timestamp proposals, 4 repeated ASR cues and 0 human-reviewed rows.

MLX Whisper selective inference ran on 89 windows from source audio and Demucs vocals (178 track runs) in 54.79 seconds. Exact normalized transcript agreement was 44 windows, 34 differed, and both were blank in 11; none of these counts establishes speech absence. The measured maximum process RSS was 826 MiB, peak process footprint 2.85 GiB, with no swap. The four repeated “看够了” rows remain unconfirmed; broad context ASR recognizes a later phrase, while per-cue windows are inconsistent. Timing proposals were checked against source/vocals word timestamps, but ambiguous boundaries remain in review.

The local Qwen3:8b repair handled 27 dense lines; 13 candidates were shorter. A separate review SRT also replaces two obvious English tokens in Vietnamese (`yet`, `sassy`). The combined review draft changes 15 cues and still has 19 density warnings under the existing timestamps. It is not semantically approved, is not used by the job, and did not overwrite the canonical translated SRT. No series character dictionary was made because no character names or relationships were confirmed.

All three existing profile reference WAVs are present, 9.568–13.440 seconds, and MLX Whisper reproduced the stored Chinese transcripts with character error rate 0.0. Their consent field is `approved`, but all three profile links on this job remain `needs_review`; ECAPA scores are 0.9984, 0.9995 and 0.9976 and are not identity proof. No clone generation was run for this job.

TalkNet-ASD was installed locally from upstream commit `6d6821479af485e251c4991487e40573b42181b4` and ran on MPS for the 20–75 second interval: 1,376 video frames, 28 anonymous face-track segments, and 2,621 normalized score windows. Wall time was 217.79 seconds; a one-second `ps` sampler observed 945.9 MiB peak RSS for the model process. Separate Metal allocation and GPU utilization were not measured. The preview is 55.04 seconds H.264/AAC and full FFmpeg decode passed. The adapter surfaced anonymous visual candidates on 22 cues, including one currently unmapped cue; there are **0 confirmed track-to-speaker mappings** and no human-confirmed visual calibration. The preview/report are local review material only.

Regression after the v2 patch:

- `npm test`: 101 tests, 92 passed, 9 skipped by default, 0 failed.
- `npm run test:python`: 30 tests, 29 passed, 1 skipped, 0 failed.
- `VDL_BROWSER_TEST=1 node --test test/browser.test.js`: 9 passed, 0 failed.
- `npm run check:ai`: all configured local engines report ready and inference-verified.
- `node --test test/episode-quality.test.js test/subtitle-quality.test.js`: 20 passed, 0 failed.

The current job remains `needs_review`. No full dubbed episode, post-clone verification report, or `voice.wav.metrics.json` exists because the independent review and consent-link gates have not been completed. No source/video/SRT/checkpoint file was overwritten.

## Export refactor validation on Linux x86_64, 2026-12-14

This run used Python 3.12, NumPy 2.3.5, FFmpeg 7.1.6 and a CPU-only environment. No production episode, SQLite checkpoint or approved character recording was available. The historical Mac measurements above describe a separate environment.

### Cached WAV benchmark

The same `scripts/benchmark_audio_pipeline.py` ran against the parent revision and the refactor. Each of three repetitions used the same 435.329 s test timeline with 111 cached tone clips and 23 clips requiring FFmpeg tempo fitting. Fixture setup and output hashing were excluded.

| Configuration | Run 1 | Run 2 | Run 3 | Total |
| --- | ---: | ---: | ---: | ---: |
| Parent `7e2a0a5`, scalar Python | 11.0914 s | 11.4233 s | 11.0418 s | 33.5565 s |
| Refactor with NumPy | 1.7543 s | 2.0117 s | 1.8286 s | 5.5946 s |
| Refactor with release Rust mixer | 1.9117 s | 1.7448 s | 1.6258 s | 5.2823 s |

All nine WAVs had SHA-256 `fa57d23a2c85954c6a80d6c5cab81b9df41b81fac3e86034ac9eaf9c51b0142d`. These times cover cached clip processing and mixing only. A production comparison needs separate cold and warm runs on the same authorized episodes with QA and full decode enabled.

### Model and output checks

- A reduced, randomly initialized VoxCPM2 model from mlx-audio 0.6.8 ran on MLX CPU 0.32.5 with a synthetic reference tone. Fixed-seed samples matched with and without the reference adapter. Three test generations used one reference encode and two hits. This checks the code path only. Production weights, speaker likeness and Metal throughput remain untested.
- A four-second fixture used two eSpeak Vietnamese lines supplied through the PCM cache, a test video, a background tone and MLX Whisper Tiny 0.4.3. Both outputs passed full decode, had H.264 and AAC streams of 4 s each, and matched byte for byte. Each mode passed the first line and flagged the second for review. The second transcript varied. Batch size two fell back on one window and took 146.92 s in QA versus 119.37 s with batch size one. The runs shared CPU resources with other work. Batching remains optional and is disabled in the fast preset.
- The original handoff integration test timed out on the parent. After the queue fix, 114 Node tests including 12 Chromium tests, 46 Python tests including Rust parity, and 3 Rust mixer tests passed. Strict QA blocked publication of a separate short-cue fixture as expected.
