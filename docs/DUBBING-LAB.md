# Dubbing quality lab

These commands help inspect the current automatic-dubbing checkpoint and run isolated experiments. They do not change the production pipeline or automatically approve speakers. Use only video and voice samples you are authorized to process.

## Diagnose a review job

```sh
npm run dub:diagnose -- --job <JOB_ID> --out /tmp/dub-review.json
```

Reads the local SQLite checkpoint and writes cue status, timing coverage, speaker evidence and review reasons to a JSON report. It opens the database read-only. The report may include dialogue text; keep it private and outside the repository.

## Run the speaker-first experiment

```sh
npm run dub:speaker-first -- --job <JOB_ID> --language zh --audio source --authorized --out /tmp/speaker-first.json
```

This uses the checkpoint's exclusive Pyannote turns to build bounded speaker windows, then runs local Whisper on each window. Use `--audio vocals` to compare the separated vocal track. The output is experimental: empty ASR windows and low overlap with existing cues need review. It is not integrated with translation or video export, and does not edit the checkpoint or SRT files.

## Compare VoxCPM2 4-bit and 8-bit

Prepare an authorized reference WAV, a UTF-8 text file with its exact transcript, and a UTF-8 text file containing one Vietnamese test sentence. Keep the benchmark output directory new and private; generated speech can reproduce the reference voice.

```sh
npm run dub:benchmark -- \
  --reference /path/to/approved.wav \
  --transcript-file /path/to/reference.txt \
  --target-file /path/to/vi.txt \
  --out /tmp/clone-ab \
  --authorized

npm run dub:score -- \
  --reference /path/to/approved.wav \
  --target-file /path/to/vi.txt \
  --benchmark-dir /tmp/clone-ab \
  --speaker-python .speaker-venv/bin/python \
  --whisper-python .venv/bin/python \
  --authorized
```

Each quantization runs in a separate worker with one model load and identical input. The first run may download model weights. `comparison.json` reports inference/load timing and process/Metal memory; the scoring command adds ECAPA similarity and Whisper transcripts. Listen to all generated samples: neither automated metric assesses naturalness, synchronization or voice identity conclusively. GPU utilization is not measured by MLX peak-memory counters. Keep 4-bit as the application default unless a larger, listened-to comparison supports changing it.

## Safety and limits

- Do not commit checkpoint reports, reference audio, transcripts, generated samples or benchmark output.
- The diagnostic and speaker-first commands are separate from dubbing/export; they never resolve review gates.
- The 4-bit/8-bit script is an isolated benchmark, not the app's production model selector.
- These tools do not establish that a full episode is correctly aligned or ready to export. Review speaker mappings and consent in the Studio UI before continuing a job.
