# Episode quality v2 — deployment and test

Base: `558f33b181a810eb29689605452e86fa7ff01103`. Keep your old output, original SRT, and `.download-state`. Stop the server and run the bundled `apply.py --check .` followed by `apply.py .` from the repository. Do not apply the previous ASR ZIP again. Only source/test/docs should be committed.

## Scope and safety

- Separates ASR/translation/timing warnings from speaker confidence for new analysis. The production continue and generation gates both check independent quality acknowledgement. Existing LOW labels are not silently upgraded. Existing checkpoint can be opened after patch and reviewed; no need to rerun all AI just to add the UI controls.
- For a timing proposal, compare the real audio with the source first. The UI button only fills the timestamp fields; it does not confirm the speaker or the quality review. If timing or text is edited, old acknowledgement is cleared. Do not mark a repeated phrase as no-speech unless confirmed from source audio. The audit can detect missing temporal coverage; it cannot conclude that dialogue was deleted.
- `episode-audit.mjs` is read-only against SQLite; it writes a new private report. It does not mutate the checkpoint, profiles, media or SRT. Profile presence, approved status, and ECAPA are not proof of voice identity. Use existing UI to listen, match each approved profile and resolve unmapped cues.
- No fresh episode data is embedded in this patch. The new job's actual decisions, full export, clone quality and runtime benchmarks must be performed locally.

## Regression tests

```sh
node --test test/episode-quality.test.js test/subtitle-quality.test.js
npm test
npm run test:python
VDL_BROWSER_TEST=1 node --test test/browser.test.js
npm run check:ai
```

## Diagnose the existing job (no reanalysis needed)

From the repository root; replace `OLD` with the actual old original SRT path. `--old` and `--draft` are optional. `--out` must be a new private file. Run only against the authorized episode.

```sh
DIR=asr-translation-fix-test
JOB=d3cad060-ccd9-4ae1-b738-eaa2b8123d43
OLD=/absolute/path/to/old/episode-01.mp4.original.srt
node scripts/episode-audit.mjs \
  --old "$OLD" \
  --source "$DIR/episode-01-fresh.mp4.original.srt" \
  --translated "$DIR/episode-01-fresh.mp4.translated.srt" \
  --draft "$DIR/episode-01-fresh.mp4.translated.review-draft.srt" \
  --quality "$DIR/subtitle-quality.json" \
  --db .download-state/studio.sqlite --job "$JOB" \
  --out /tmp/episode-01-quality-v2.json
```

Check `versionComparison.rows` (137 old cues; some may map to the same new cue) and `sourceFlags`. Listen to low-coverage and changed-text rows using the authorized original track. Check `job.rows` for unmapped, pending quality, and timing proposals. Check `profileAudit` and `duplicateProfileIds`. A change of 26 in net cue count is not proof that 26 specific lines vanished.

## Translation improvement

Copy `docs/character-dictionary.example.json` to a private series dictionary and fill only confirmed terms/relations. Example schema: `{ "schema":1, "terms":[{"source":"SOURCE_NAME","target":"VI_NAME"}], "relationships":[{"speaker":"CHARACTER_A","listener":"CHARACTER_B","self":"em","address":"chị"}] }`. Names are placeholders, not inferred character identities. Set `STUDIO_CHARACTER_DICTIONARY` to this private absolute path before starting the server for new translations. The dictionary supplies context only; it does not infer listener identity.

```sh
node scripts/repair-translation.mjs \
  --source "$DIR/episode-01-fresh.mp4.original.srt" \
  --translated "$DIR/episode-01-fresh.mp4.translated.srt" \
  --out /tmp/episode-01-concise-draft.srt \
  --model qwen3:8b --authorized
```

Add `--dictionary /absolute/path/private-dictionary.json` if available. The script asks Ollama to revise only dense lines and keeps a shorter candidate **in a draft**, never the canonical SRT. Review source meaning, names and pronouns; the JSON report records original/candidate text. Apply accepted wording to the existing job timeline in UI by source cue ID and actual part boundaries. Do not replace aligned timeline by index if cues were split. Correcting source transcript requires an evidence-backed re-transcription and fresh source/translated pair if the canonical transcript changes. Preserve old files and review decisions.

## Active speaker detection (local TalkNet runner)

`npm run setup:asd` installs the optional local dependencies, checks out the pinned MIT-licensed TalkNet-ASD source into ignored `.download-state`, applies the MPS/CPU runtime patch and downloads its TalkSet weights. Run a selected interval with `.venv/bin/python scripts/run_active_speaker.py --video <authorized.mp4> --start 300 --duration 60`. It writes the video-hash-bound `<video>.asd.json`, anonymous track IDs and a non-destructive annotated preview under `.download-state`. Scores are sigmoid-normalized from TalkNet's raw active-speaker logits. The sidecar may be loaded by a fresh production analysis. `applyVisualEvidence` shows anonymous track candidates even before calibration; only an explicitly human-confirmed `trackMappings` entry can suggest an episode speaker. This does not identify a person or auto-confirm a speaker. The model and weights are local after setup; no paid API is used.

For other local ASD engines, the adapter accepts the same sidecar shape:

```json
{
  "schema":1,
  "mediaSha256":"SHA256_OF_EXACT_VIDEO",
  "trackMappings":[{"trackId":"anonymous-track-1","speakerId":"SPEAKER_00","confirmed":true}],
  "windows":[{"trackId":"anonymous-track-1","start":1.0,"end":2.0,"score":0.92}]
}
```

Scores must be normalized to [0,1] according to the model's documented output. Mapping must be independently confirmed for this episode (not copied across scene/track IDs). The adapter checks the video hash, surfaces uncalibrated anonymous candidates, uses confirmed mappings and high-score windows, records conflicts, and only suggests unknown speakers. It does not identify real people, raise confidence or confirm a speaker. Thresholds are heuristics pending ground-truth calibration. TalkNet inference alone does not supply a human-confirmed track-to-speaker calibration.

## Export and QA

Restart server with `npm run web`. Open the existing job in AI Studio. Correct the source-based ASR/timing/translation defects, acknowledge the quality checkbox, resolve speaker mappings and confirm approved profiles. Do not bulk approve unknown mappings. The prior review gate remains. Click continue only after all required review is complete. Do not overwrite earlier MP4. `post-clone-verification.json` compares voice-only track windows against expected Vietnamese; short/overlapping cues are flagged rather than falsely passed. This is automatic text comparison, not voice quality or translation accuracy. By default it reports warnings and does not block output; set `STUDIO_POSTCLONE_STRICT=1` to block on any review/failure (may block short cues). `STUDIO_POSTCLONE_VERIFY=0` explicitly disables. FFmpeg full video/audio decode check runs before publishing output by default; `STUDIO_VERIFY_FULL_OUTPUT=0` disables it only if explicitly wanted. The output must be close to the source duration. `voice.wav.metrics.json` records the post-clone summary; no fake pass on error.

## Performance

Targeted ASR now decodes each source/vocals track into 16 kHz mono PCM once, reads only the window samples with `wave`, reuses exact duplicate windows in a bounded cache, and invalidates the previous ASR cache algorithm key. It does not lower model confidence or omit difficult cues. Actual GPU/RAM/time benefit is unmeasured until run on the M3 Pro. The post-clone verification and full decode add work; compare stage times independently.

## Data handling

Do not commit reports, reference audio, audio/video, checkpoint, dictionary contents or local transcripts. Preserve old versions and commit only source/test/docs. The included tests use synthetic fixtures/mocked Whisper; they are not MLX inference tests.
