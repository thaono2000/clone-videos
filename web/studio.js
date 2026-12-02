// Shares the local authenticated API and DOM helpers in app.js.
let studioState = null, editorId = null, studioBusy = false, libraryKey = '', speakerReview = null;
const studioNotice = (text, error = false) => {
  $('studioNotice').textContent = text;
  $('studioNotice').classList.toggle('error', error);
};
const studioOpts = () => ({
  authorized: $('aiAuthorized').checked,
  voiceAuthorized: $('aiVoiceAuthorized').checked,
  source: $('aiSource').value,
  target: $('aiTarget').value,
  model: $('aiModel').value.trim(),
  whisperModel: $('aiWhisper').value,
  batchSize: Number($('aiBatch').value),
  mode: $('aiMode').value,
  tts: $('aiTts').value,
  voiceSample: $('aiVoiceSample').value.trim(),
  voiceText: $('aiVoiceText').value.trim(),
});
const asset = (id, variant = 'video', download = false) => '/api/studio/asset?' + new URLSearchParams({ id, variant, ...(download ? { download: '1' } : {}) });
const subtitleUrl = (id, variant, vtt = false) => '/api/studio/subtitle?' + new URLSearchParams({ id, variant, ...(vtt ? { vtt: '1' } : {}) });
function btn(text, fn) { const button = elem('button', text, 'secondary mini'); button.addEventListener('click', fn); return button; }
function link(text, url, name) { const a = elem('a', text, 'secondary mini'); a.href = url; a.download = name; return a; }
function filtered() { const q = $('librarySearch').value.toLowerCase(); return (studioState?.library || []).filter(f => f.id.toLowerCase().includes(q)); }

function renderLibrary(force = false) {
  const items = filtered(), key = JSON.stringify(items);
  if (key === libraryKey && !force) return;
  libraryKey = key;
  const list = $('library'); list.replaceChildren();
  $('libraryCount').textContent = `${items.length}/${studioState?.library.length || 0} video · ${studioState?.root || ''}`;
  if (!items.length) list.append(elem('div', 'Chưa có video phù hợp.', 'empty'));
  for (const file of items) {
    const card = elem('article', undefined, 'media-card');
    card.append(elem('div', file.name, 'media-name'), elem('p', `${file.folder || 'Thư mục gốc'} · ${(file.size / 1048576).toFixed(1)} MB`, 'muted'));
    card.append(elem('p', `${file.original ? '✓ SRT gốc' : '○ SRT gốc'} · ${file.translated ? '✓ Đã dịch' : '○ Chưa dịch'} · ${file.dub ? '✓ Đã lồng tiếng' : '○ Chưa lồng tiếng'}`, 'muted'));
    const buttons = elem('div', undefined, 'media-buttons');
    buttons.append(btn('Xem / sửa SRT', () => openEditor(file)), btn('Nhận diện', () => enqueue(file, 'transcribe')), btn('Dịch', () => enqueue(file, 'translate')), btn('Xuất MP4', () => enqueue(file, 'export')), btn('Toàn bộ AI', () => enqueue(file, 'pipeline')));
    const manual = btn('Clone một giọng', () => enqueue(file, 'dub'));
    manual.disabled = !file.translated;
    manual.title = file.translated ? 'Dùng một mẫu giọng thủ công cho video' : 'Cần có phụ đề tiếng Việt đã dịch';
    const automatic = btn('Tự động lồng tiếng nhiều speaker', () => enqueue(file, 'dub-auto'));
    automatic.title = 'Tự nhận diện người nói, tạo mẫu giọng, rồi yêu cầu duyệt trước khi clone';
    buttons.append(manual, automatic);
    if (file.soft) buttons.append(link('MP4 soft', asset(file.id, 'soft', true), file.name + '.studio-soft.mp4'));
    if (file.burn) buttons.append(link('MP4 burn', asset(file.id, 'burn', true), file.name + '.studio-burn.mp4'));
    if (file.dub) buttons.append(link('MP4 lồng tiếng', asset(file.id, 'dub', true), file.name + '.studio-dub.mp4'));
    card.append(buttons); list.append(card);
  }
}

function renderStudio(state) {
  studioState = state; renderLibrary();
  const body = $('studioJobs'); body.replaceChildren();
  if (!state.jobs.length) empty(body, 5, 'Chưa có tác vụ AI.');
  for (const job of state.jobs) {
    const row = elem('tr'); cell(row, job.media);
    cell(row, ({ pipeline: 'Toàn bộ', transcribe: 'Nhận diện', translate: 'Dịch', export: 'Xuất', dub: 'Clone một giọng', 'dub-auto': 'Tự động nhiều speaker' })[job.kind] || job.kind);
    badge(row, job.status);
    const detail = cell(row, job.detail); const progress = elem('progress'); progress.max = 100; progress.value = job.percent; progress.className = 'job-progress'; detail.append(progress, elem('span', `${job.percent}% · ${job.stage || ''}`, 'path'));
    const actions = cell(row);
    if (job.status === 'needs_review') actions.append(btn('Duyệt speaker', () => openSpeakerReview(job.id)));
    if (job.kind === 'dub-auto' && job.status === 'done') actions.append(btn('Xem timeline / tạo lại câu', () => openSpeakerReview(job.id)));
    if (['queued', 'running', 'pending', 'needs_review'].includes(job.status)) actions.append(btn('Hủy', () => studioAction('cancel', { id: job.id })));
    if (['failed', 'pending', 'canceled'].includes(job.status)) actions.append(btn('Thử lại', () => studioAction('retry', { id: job.id, authorized: $('aiAuthorized').checked, voiceAuthorized: $('aiVoiceAuthorized').checked })));
    row.append(actions); body.append(row);
  }
}

async function refreshStudio() {
  if (!$('studioView').hidden && !studioBusy) {
    try { renderStudio(await api('studio/state')); }
    catch (error) { studioNotice(error.message, true); }
  }
  setTimeout(refreshStudio, 1800);
}

async function studioAction(path, data) {
  try {
    studioBusy = true;
    const result = await api('studio/' + path, data);
    studioNotice('Đã tiếp nhận yêu cầu.');
    renderStudio(await api('studio/state'));
    return result;
  } catch (error) { studioNotice(error.message, true); }
  finally { studioBusy = false; }
}

async function enqueue(file, kind) {
  const opts = studioOpts();
  if (kind === 'dub-auto' && !opts.authorized) return studioNotice('Xác nhận quyền xử lý nội dung trước khi phân tích.', true);
  return studioAction('enqueue', { ...opts, media: file.id, kind });
}

function engineWord(state) {
  const yes = value => value ? 'có' : 'chưa';
  const model = state.modelDownloaded === null ? 'không cần model' : `model ${yes(state.modelDownloaded)}`;
  const verify = state.inferenceVerified ? 'đã inference' : 'chưa inference';
  const runtime = state.runtimeReady ? 'runtime sẵn' : 'runtime chưa sẵn';
  return `${state.installed ? 'đã cài' : 'chưa cài'} · ${model} · ${runtime} · ${verify}`;
}

function renderEngineHealth(health) {
  const panel = $('engineHealth'); panel.replaceChildren();
  const labels = { mlxWhisper: 'MLX Whisper', ollama: 'Ollama / Qwen3 8B', demucs: 'Demucs', pyannote: 'Pyannote Community-1', speechbrain: 'SpeechBrain ECAPA', voxcpm2: 'VoxCPM2 MLX', ffmpeg: 'FFmpeg / FFprobe' };
  for (const [key, state] of Object.entries(health.engines || {})) {
    const row = elem('div', undefined, 'engine-status');
    row.append(elem('strong', labels[key] || key), elem('span', engineWord(state), state.ready ? 'engine-ready' : 'muted'), elem('small', state.details || ''));
    panel.append(row);
  }
  if (!health.hfTokenConfigured && health.engines?.pyannote?.installed) panel.append(elem('p', 'Pyannote cần token Hugging Face local sau khi bạn chấp nhận điều khoản model. Không nhập token vào giao diện này.', 'muted'));
}

async function checkAI() {
  try {
    const health = await api('studio/health');
    renderEngineHealth(health);
    $('aiHealth').textContent = Object.values(health.engines || {}).every(engine => engine.ready) ? 'Các engine đã được inference kiểm chứng.' : 'Trạng thái từng engine ở bên dưới; READY chỉ sau inference thành công.';
    const dataList = $('aiModels'); dataList.replaceChildren();
    for (const name of health.models || []) { const option = elem('option'); option.value = name; dataList.append(option); }
  } catch (error) { studioNotice(error.message, true); }
}

function renderProfiles(review) {
  const box = $('speakerProfiles'); box.replaceChildren();
  if (!review.profiles?.length) { box.append(elem('p', 'Series này chưa có voice profile đã duyệt.', 'muted')); return; }
  for (const profile of review.profiles) {
    const card = elem('article', undefined, 'speaker-profile');
    card.append(elem('strong', profile.character_name || profile.origin_speaker_id), elem('small', `Chất lượng mẫu ${profile.quality}/100 · profile ${profile.id.slice(0, 8)}`, 'muted'));
    const audio = elem('audio'); audio.controls = true; audio.preload = 'none'; audio.src = '/api/studio/voice-sample?id=' + encodeURIComponent(profile.id); card.append(audio);
    const name = elem('input'); name.value = profile.character_name || ''; name.placeholder = 'Tên nhân vật (không bắt buộc)';
    const preview = elem('audio'); preview.controls = true; preview.preload = 'none'; preview.hidden = true;
    const verification = elem('small', 'Chưa tạo bài kiểm tra giọng clone.', 'muted');
    card.append(preview, verification, btn('Tạo và nghe thử giọng đã clone', async event => {
      const button = event.currentTarget; button.disabled = true; button.textContent = 'Đang tạo preview…';
      const result = await studioAction('voices/preview', { ...studioOpts(), media: review.job.media, profileId: profile.id, text: 'Xin chào. Đây là giọng thử tiếng Việt.' });
      if (result?.url) {
        preview.src = result.url; preview.hidden = false;
        const similarity = result.verification?.cosine_similarity;
        const passed = result.metrics?.speaker_references?.[0];
        verification.textContent = `ECAPA cosine ${Number.isFinite(similarity) ? similarity.toFixed(3) : 'không có'} · ref audio ${passed?.reference_audio_passed_to_model ? 'đã truyền' : 'không xác nhận'} · ref transcript ${passed?.reference_text_passed_to_model ? 'đã truyền' : 'không xác nhận'}. Điểm này chỉ để tham khảo; hãy nghe preview để xác nhận.`;
        await preview.play().catch(() => {});
      }
      button.disabled = false; button.textContent = 'Tạo và nghe thử giọng đã clone';
    }));
    card.append(name, btn('Đổi tên', async () => { await studioAction('voices/rename', { authorized: $('aiAuthorized').checked, media: review.job.media, profileId: profile.id, characterName: name.value }); await openSpeakerReview(review.job.id); }), btn('Thu hồi quyền / xóa mẫu', async () => { if (!confirm('Thu hồi profile này và xóa file mẫu giọng?')) return; await studioAction('voices/revoke', { authorized: $('aiAuthorized').checked, media: review.job.media, profileId: profile.id }); await openSpeakerReview(review.job.id); }));
    box.append(card);
  }
}

function renderSpeakerCards(review) {
  const box = $('speakerCards'); box.replaceChildren();
  for (const speaker of review.speakers) {
    const card = elem('article', undefined, 'speaker-card');
    card.append(elem('h3', `${speaker.speakerId} · ${speaker.turnCount} lượt nói`));
    const candidates = speaker.candidates?.length ? speaker.candidates : (speaker.reference ? [speaker.reference] : []);
    const issueLabels = { too_little_speech: 'ít lời nói', transcript_too_short: 'transcript mẫu quá ngắn', transcript_language_mismatch: 'sai ngôn ngữ nhận diện', transcript_duration_mismatch: 'độ dài transcript không khớp audio', transcript_rate_mismatch: 'tốc độ transcript bất thường', clipping: 'âm thanh bị méo', overlap: 'lời nói chồng nhau', too_quiet: 'âm lượng thấp', too_noisy: 'nhiễu nền cao', duration: 'độ dài không phù hợp' };
    const candidateRadios = [];
    if (candidates.length) {
      for (const [index, candidate] of candidates.entries()) {
        const sample = elem('div', undefined, 'speaker-candidate');
        const radio = document.createElement('input'); radio.type = 'radio'; radio.name = `candidate-${speaker.speakerId}`; radio.value = candidate.candidateId || 'c00'; radio.checked = candidate.candidateId === speaker.reference?.candidateId || (!speaker.reference?.candidateId && index === 0); candidateRadios.push(radio);
        const choose = elem('label', undefined, 'candidate-select'); choose.append(radio, document.createTextNode(` Dùng mẫu ${index + 1}`));
        const issues = (candidate.issues || []).map(issue => issueLabels[issue] || issue).join(', ') || 'không có cảnh báo';
        sample.append(choose, elem('p', `${candidate.duration}s · tổng ${candidate.score}/100 · audio ${candidate.audio_score ?? candidate.score}/100 · transcript ${candidate.transcript_score ?? '—'}/100 · SNR ${candidate.snr_db == null ? '—' : `${candidate.snr_db} dB`} · ${issues}`, 'muted'));
        const audio = elem('audio'); audio.controls = true; audio.preload = 'none'; audio.src = candidate.sampleUrl || speaker.reference.sampleUrl; sample.append(audio);
        sample.append(elem('p', `Transcript (${candidate.language || 'ngôn ngữ tự nhận diện'}; ${candidate.units_per_speech_second ?? '—'} đơn vị/giây lời nói): ${candidate.transcript || 'trống'}`, 'muted'));
        const clonePreview = elem('audio'); clonePreview.controls = true; clonePreview.preload = 'none'; clonePreview.hidden = true;
        const cloneResult = elem('p', 'Chưa chạy thử clone với mẫu này.', 'muted');
        sample.append(btn('Clone thử và so sánh mẫu này', async event => {
          const button = event.currentTarget; button.disabled = true; button.textContent = 'Đang chạy VoxCPM2…';
          try {
            const result = await studioAction('speakers/preview-candidate', { authorized: $('aiAuthorized').checked, voiceAuthorized: $('aiVoiceAuthorized').checked, jobId: review.job.id, speakerId: speaker.speakerId, candidateId: candidate.candidateId || 'c00', acceptQuality: acceptQuality?.checked === true });
            if (result?.url) {
              clonePreview.src = result.url; clonePreview.hidden = false;
              const similarity = result.verification?.cosine_similarity;
              const ref = result.metrics?.speaker_references?.[0];
              cloneResult.textContent = `ECAPA ${Number.isFinite(similarity) ? similarity.toFixed(3) : '—'} · ${result.metrics?.elapsed_seconds ?? '—'}s · ref audio ${ref?.reference_audio_passed_to_model ? 'đã truyền' : 'không xác nhận'} · transcript ${ref?.reference_text_passed_to_model ? 'đã truyền' : 'không xác nhận'}. Hãy nghe cả mẫu gốc và clone; ECAPA không tự quyết định chất lượng.`;
              await clonePreview.play().catch(() => {});
            }
          } finally { button.disabled = false; button.textContent = 'Clone thử và so sánh mẫu này'; }
        }), clonePreview, cloneResult);
        card.append(sample);
      }
    } else card.append(elem('p', 'Không tìm được mẫu giọng đủ dài cho speaker này. Có thể ghép profile đã duyệt.', 'notice warning'));
    const name = elem('input'); name.placeholder = 'Tên nhân vật (không bắt buộc)';
    const acceptQuality = document.createElement('input'); acceptQuality.type = 'checkbox';
    acceptQuality.dataset.acceptQuality = 'true';
    const qualityLabel = elem('label', undefined, 'quality-confirm'); qualityLabel.append(acceptQuality, document.createTextNode(' Tôi đã nghe thử và chấp nhận cảnh báo chất lượng mẫu.'));
    if (candidates.some(candidate => candidate.issues?.length)) card.append(qualityLabel);
    if (candidates.length > 1) {
      const batchResults = elem('div', undefined, 'candidate-batch-results');
      const compareButton = btn('So sánh tối đa 3 mẫu tốt nhất', async event => {
        const button = event.currentTarget; button.disabled = true; button.textContent = 'Đang thử các mẫu, chỉ nạp VoxCPM2 một lần…';
        try {
          const result = await studioAction('speakers/preview-candidates', { authorized: $('aiAuthorized').checked, voiceAuthorized: $('aiVoiceAuthorized').checked, jobId: review.job.id, speakerId: speaker.speakerId, acceptQuality: acceptQuality.checked, text: 'Xin chào. Đây là câu thử giọng tiếng Việt.' });
          if (!result?.results?.length) return;
          batchResults.replaceChildren(elem('p', `Đã thử ${result.results.length} mẫu trong ${result.metrics?.elapsed_seconds ?? '—'} giây; ${result.metrics?.generation_calls ?? '—'} lượt tạo, ${result.metrics?.cache_hits ?? 0} cache hit. ${result.rankingNote}`, 'muted'));
          for (const [index, item] of result.results.entries()) {
            const audit = item.referenceAudit;
            const row = elem('section', undefined, 'speaker-candidate');
            row.append(elem('strong', `${index === 0 ? 'Khuyến nghị nghe trước · ' : ''}Mẫu ${candidates.findIndex(candidate => candidate.candidateId === item.candidateId) + 1} · điểm chẩn đoán ${item.diagnosticScore}/100`));
            const clone = elem('audio'); clone.controls = true; clone.preload = 'none'; clone.src = item.url; row.append(clone);
            row.append(elem('p', `Whisper tiếng Việt: ${item.recognizedText || 'không nhận ra lời thoại'} · khớp câu thử ${item.intelligibilityPercent}% · ECAPA ${Number.isFinite(item.verification?.cosine_similarity) ? item.verification.cosine_similarity.toFixed(3) : '—'}.`, 'muted'));
            row.append(elem('p', `Reference audio ${audit?.reference_audio_passed_to_model ? 'đã truyền' : 'không xác nhận'} · transcript ${audit?.reference_text_passed_to_model ? 'đã truyền' : 'không xác nhận'}. Điểm chỉ hỗ trợ chọn mẫu; hãy nghe cả audio gốc và clone.`, 'muted'));
            batchResults.append(row);
          }
        } finally { button.disabled = false; button.textContent = 'So sánh tối đa 3 mẫu tốt nhất'; }
      });
      card.append(compareButton, batchResults);
    }
    const bulkSelect = document.createElement('input'); bulkSelect.type = 'checkbox'; bulkSelect.className = 'bulk-approve';
    const bulkLabel = elem('label', undefined, 'quality-confirm'); bulkLabel.append(bulkSelect, document.createTextNode(' Duyệt profile này cùng nhóm (mẫu đã chọn ở trên).')); card.append(bulkLabel);
    const approve = btn('Duyệt mẫu và tạo profile', async () => {
      const candidateId = candidateRadios.find(radio => radio.checked)?.value;
      await studioAction('speakers/review', { authorized: $('aiAuthorized').checked, voiceAuthorized: $('aiVoiceAuthorized').checked, jobId: review.job.id, speakerId: speaker.speakerId, candidateId, action: 'approve', characterName: name.value, acceptQuality: acceptQuality.checked });
      await openSpeakerReview(review.job.id);
    });
    approve.disabled = !candidates.length;
    card.append(name, approve);
    const matches = elem('select'); matches.append(new Option('Ghép với profile đã duyệt…', ''));
    for (const profile of review.profiles || []) {
      const similarity = speaker.matches?.find(match => match.profileId === profile.id)?.score;
      const option = new Option(`${profile.character_name || profile.origin_speaker_id}${Number.isFinite(similarity) ? ` · ECAPA ${similarity.toFixed(3)}` : ''}`, profile.id);
      matches.append(option);
    }
    const match = btn('Ghép profile', async () => {
      if (!matches.value) return studioNotice('Chọn voice profile trước.', true);
      await studioAction('speakers/review', { authorized: $('aiAuthorized').checked, voiceAuthorized: $('aiVoiceAuthorized').checked, jobId: review.job.id, speakerId: speaker.speakerId, action: 'match', profileId: matches.value });
      await openSpeakerReview(review.job.id);
    });
    card.append(matches, match, btn('Đánh dấu chưa ghép', async () => {
      await studioAction('speakers/review', { authorized: $('aiAuthorized').checked, voiceAuthorized: $('aiVoiceAuthorized').checked, jobId: review.job.id, speakerId: speaker.speakerId, action: 'unmap' });
      await openSpeakerReview(review.job.id);
    }));
    if (speaker.assignment?.status === 'matched') card.append(elem('p', `Đã ghép: ${speaker.assignment.profile_id.slice(0, 8)} · ECAPA ${Number(speaker.assignment.score || 0).toFixed(3)}`, 'engine-ready'));
    box.append(card);
  }
}

async function bulkApproveSpeakers() {
  if (!speakerReview) return;
  const items = [...$('speakerCards').children].flatMap(card => {
    if (!card.querySelector('.bulk-approve')?.checked) return [];
    const speakerId = card.querySelector('h3')?.textContent.split(' · ')[0];
    return [{ speakerId, candidateId: card.querySelector('input[type="radio"]:checked')?.value, characterName: card.querySelector('input[placeholder="Tên nhân vật (không bắt buộc)"]')?.value || '', acceptQuality: card.querySelector('input[data-accept-quality]')?.checked === true }];
  });
  if (!items.length) return studioNotice('Chọn ít nhất một speaker để duyệt cùng lúc.', true);
  const result = await studioAction('speakers/review-bulk', { authorized: $('aiAuthorized').checked, voiceAuthorized: $('aiVoiceAuthorized').checked, jobId: speakerReview.job.id, items });
  if (result) { speakerReview = result; renderSpeakerCards(result); renderTimeline(result); studioNotice(`Đã duyệt ${items.length} voice profile.`); }
}

function renderTimeline(review) {
  const body = $('dubTimeline'); body.replaceChildren();
  const speakerIds = review.speakers.map(s => s.speakerId);
  for (const [index, cue] of review.cues.entries()) {
    const confidenceStatus = cue.speakerConfidenceStatus || 'LOW_CONFIDENCE';
    const row = elem('tr');
    const time = cell(row); const start = elem('input'); start.type = 'number'; start.step = '0.01'; start.min = '0'; start.value = cue.start; start.dataset.field = 'start';
    const end = elem('input'); end.type = 'number'; end.step = '0.01'; end.min = '0'; end.value = cue.end; end.dataset.field = 'end';
    const sourceAudio = elem('audio'); sourceAudio.controls = true; sourceAudio.preload = 'none'; sourceAudio.src = `/api/studio/cue-audio?job=${encodeURIComponent(review.job.id)}&index=${index}`;
    time.append(start, document.createTextNode(' → '), end, elem('small', cue.sourceText || '', 'muted'), sourceAudio);
    const who = cell(row); const select = elem('select'); select.dataset.field = 'speakerId'; select.append(new Option('Chưa xác định', ''));
    for (const id of speakerIds) select.append(new Option(id, id)); select.value = cue.speakerId || cue.suggestedSpeakerId || ''; who.append(select);
    const text = cell(row); const textarea = elem('textarea'); textarea.value = cue.text; textarea.dataset.field = 'text'; textarea.rows = 2; textarea.title = cue.sourceText || ''; text.append(textarea);
    const evidence = cue.speakerEvidence;
    const evidenceLabel = evidence?.method === 'bracketed-turns' ? `turn kẹp ${evidence.beforeGap}s / ${evidence.afterGap}s`
      : evidence?.method === 'nearest-turn' ? `turn gần ${evidence.gap}s`
        : evidence?.method === 'speaker-embedding' ? `ECAPA ${Math.round((evidence.score || 0) * 100)}%`
          : `độ phủ ${Math.round((cue.confidence || 0) * 100)}%`;
    const statusLabel = confidenceStatus === 'HIGH_CONFIDENCE' ? 'HIGH_CONFIDENCE · tự ghép'
      : confidenceStatus === 'MEDIUM_CONFIDENCE' ? 'MEDIUM_CONFIDENCE · cần xác nhận'
        : 'LOW_CONFIDENCE · cần review';
    const reasonLabels = { overlapping_speech: 'có lời chồng', temporal_embedding_conflict: 'thời gian và embedding lệch nhau', no_diarized_speech: 'Pyannote không tìm thấy lượt nói', low_temporal_coverage: 'độ phủ thời gian thấp', speaker_change_or_ambiguous: 'có thể đổi speaker trong câu', nearest_speech_turn: 'speaker ở lượt nói gần nhất', same_speaker_brackets_caption: 'cùng speaker ở trước và sau', embedding_suggestion_requires_confirmation: 'embedding chỉ là gợi ý', split_at_word_level_speaker_change_requires_review: 'tự tách tại ranh giới từ; cần xác nhận bản dịch' };
    const flags = [statusLabel, cue.overlap ? 'Chồng lời — cần tách' : '', reasonLabels[cue.speakerConfidenceReason] || cue.speakerConfidenceReason || '', evidenceLabel, `${Math.round((cue.confidence || 0) * 100)}%`].filter(Boolean);
    const state = cell(row, flags.join(' · '));
    const approved = document.createElement('input'); approved.type = 'checkbox'; approved.dataset.field = 'speakerConfirmed'; approved.checked = cue.speakerConfirmed === true; approved.disabled = !select.value || confidenceStatus === 'HIGH_CONFIDENCE';
    const approveLabel = elem('label', undefined, 'quality-confirm'); approveLabel.append(approved, document.createTextNode(' Tôi đã nghe câu gốc và xác nhận speaker này.')); state.append(approveLabel);
    select.addEventListener('change', () => { approved.disabled = !select.value || confidenceStatus === 'HIGH_CONFIDENCE'; if (select.value && select.value !== cue.speakerId) approved.checked = true; });
    if (cue.overlap && (cue.speakerIds || []).length > 1) state.append(btn('Tách dòng để sửa', () => {
      const split = cue.speakerIds.map(speakerId => ({ ...cue, speakerId, text: '' }));
      review.cues.splice(index, 1, ...split); renderTimeline(review);
    }));
    if (review.job.status === 'done') state.append(btn('Tạo lại câu này', async () => {
      const result = await studioAction('segment/regenerate', { ...studioOpts(), jobId: review.job.id, index, start: Number(start.value), end: Number(end.value), speakerId: select.value, text: textarea.value });
      if (result) { speakerReview = null; $('speakerReviewPanel').hidden = true; studioNotice('Đang tạo lại câu và ghép lại video.'); }
    }));
    row.dataset.index = index; body.append(row);
  }
}

function confirmVisibleSpeakerSuggestions() {
  let count = 0;
  for (const row of $('dubTimeline').rows) {
    if (speakerReview?.cues[Number(row.dataset.index)]?.speakerConfidenceStatus !== 'MEDIUM_CONFIDENCE') continue;
    const speaker = row.querySelector('[data-field="speakerId"]'), approval = row.querySelector('[data-field="speakerConfirmed"]');
    if (speaker?.value && approval && !approval.disabled) { approval.checked = true; count++; }
  }
  studioNotice(count ? `Đã chọn xác nhận ${count} đề xuất MEDIUM. Nghe từng câu rồi lưu timeline.` : 'Không có đề xuất MEDIUM nào đã chọn speaker.', !count);
}

function renderSpeakerTurns(review) {
  const body = $('speakerTurns'); body.replaceChildren();
  for (const [index, turn] of review.turns.entries()) {
    const overlapping = review.turns.some((other, otherIndex) => otherIndex !== index && other.speaker_id !== turn.speaker_id && Math.min(other.end, turn.end) - Math.max(other.start, turn.start) > 0.05);
    const row = elem('tr');
    cell(row, Number(turn.start).toFixed(2) + ' s');
    cell(row, Number(turn.end).toFixed(2) + ' s');
    cell(row, turn.speaker_id || 'Chưa rõ');
    cell(row, overlapping ? 'Có' : 'Không');
    body.append(row);
  }
  if (!review.turns.length) empty(body, 4, 'Pyannote chưa trả về lượt nói.');
}

async function openSpeakerReview(jobId) {
  try {
    const review = await api('studio/speakers?job=' + encodeURIComponent(jobId));
    speakerReview = review; $('speakerReviewPanel').hidden = false;
    $('speakerReviewTitle').textContent = `${review.job.media} · ${review.speakers.length} speaker · ${review.cues.length} câu thoại`;
    const benchmark = $('dubBenchmark');
    if (review.benchmark) {
      const voice = review.benchmark.voice || {};
      benchmark.hidden = false;
      benchmark.textContent = `Benchmark ${review.benchmark.engine}: voice ${review.benchmark.voiceStageElapsedSeconds}s · ghép video ${review.benchmark.renderElapsedSeconds}s · RAM đỉnh Python ${((voice.peak_rss_bytes || 0) / 1073741824).toFixed(2)} GB · MLX Metal đỉnh ${((voice.metal_peak_bytes || 0) / 1073741824).toFixed(2)} GB · ${review.benchmark.outputDurationSeconds}s. Đây là đo trong tiến trình AI và bước ghép; không phải phép đo công suất GPU.`;
    } else benchmark.hidden = true;
    const alignment = review.alignmentReport || {};
    const counts = review.cues.reduce((summary, cue) => { const status = cue.speakerConfidenceStatus || 'LOW_CONFIDENCE'; summary[status] = (summary[status] || 0) + 1; return summary; }, {});
    const alignmentCounts = review.cues.reduce((summary, cue) => {
      const key = cue.alignment?.level === 'word' ? 'word' : cue.alignment?.level === 'neighbor-offset' ? 'neighbor' : 'unaligned';
      summary[key]++;
      return summary;
    }, { word: 0, neighbor: 0, unaligned: 0 });
    $('speakerAlignmentSummary').textContent = `Whisper ${alignment.wordTimestamps || 0} mốc từ · ${alignmentCounts.word} câu căn trực tiếp · ${alignmentCounts.neighbor} câu căn theo mốc lân cận · ${alignmentCounts.unaligned} câu giữ thời gian hiện có · Pyannote exclusive: ${alignment.exclusiveDiarization ? 'có' : 'không có'} · HIGH ${counts.HIGH_CONFIDENCE || 0} · MEDIUM ${counts.MEDIUM_CONFIDENCE || 0} · LOW ${counts.LOW_CONFIDENCE || 0} · ngưỡng HIGH ${Number(alignment.thresholds?.high ?? 0.82).toFixed(2)} / MEDIUM ${Number(alignment.thresholds?.medium ?? 0.35).toFixed(2)}`;
    renderProfiles(review); renderSpeakerCards(review); renderSpeakerTurns(review); renderTimeline(review);
    $('saveDubTimeline').hidden = review.job.status !== 'needs_review';
    $('continueAutoDub').hidden = review.job.status !== 'needs_review';
    $('bulkApproveSpeakers').hidden = review.job.status !== 'needs_review';
    $('bulkConfirmMedium').hidden = review.job.status !== 'needs_review';
    $('continueAutoDub').textContent = review.job.tts === 'linh' ? 'Tạo video bằng giọng tổng hợp (không clone)' : 'Tiếp tục tạo video clone theo speaker';
    $('speakerReviewPanel').scrollIntoView({ behavior: 'smooth' });
  } catch (error) { studioNotice(error.message, true); }
}

async function saveDubTimeline() {
  if (!speakerReview) return;
  const cues = [...$('dubTimeline').rows].map(row => ({
    start: Number(row.querySelector('[data-field="start"]').value),
    end: Number(row.querySelector('[data-field="end"]').value),
    speakerId: row.querySelector('[data-field="speakerId"]').value || null,
    speakerConfirmed: row.querySelector('[data-field="speakerConfirmed"]')?.checked === true,
    text: row.querySelector('[data-field="text"]').value,
    sourceText: speakerReview.cues[Number(row.dataset.index)]?.sourceText || '',
  }));
  const result = await studioAction('timeline/save', { authorized: $('aiAuthorized').checked, jobId: speakerReview.job.id, cues });
  if (result) { speakerReview = result; renderTimeline(result); studioNotice('Đã lưu speaker timeline và SRT tiếng Việt.'); }
}

async function openEditor(file) {
  editorId = file.id; $('editorPanel').hidden = false;
  $('editorTitle').textContent = file.id;
  const video = $('studioVideo'); video.pause(); video.replaceChildren(); video.src = asset(file.id);
  for (const variant of ['original', 'translated']) if (file[variant]) {
    const track = elem('track'); track.kind = 'subtitles'; track.label = variant === 'original' ? 'Phụ đề gốc' : 'Phụ đề dịch'; track.src = subtitleUrl(file.id, variant, true); track.default = variant === 'translated'; video.append(track);
  }
  $('editorVariant').value = file.translated ? 'translated' : 'original'; $('subtitleText').value = ''; await loadSrt(); $('editorPanel').scrollIntoView({ behavior: 'smooth' });
}
async function loadSrt() {
  if (!editorId) return;
  const variant = $('editorVariant').value, url = subtitleUrl(editorId, variant);
  $('srtDownload').href = url; $('srtDownload').download = variant + '.srt';
  try { const response = await fetch(url); if (!response.ok) { $('subtitleText').value = ''; $('srtDownload').removeAttribute('href'); return; } $('subtitleText').value = await response.text(); }
  catch (error) { studioNotice(error.message, true); }
}

$('aiCheck').addEventListener('click', checkAI);
$('bulkApproveSpeakers').addEventListener('click', bulkApproveSpeakers);
$('bulkConfirmMedium').addEventListener('click', confirmVisibleSpeakerSuggestions);
$('libraryRefresh').addEventListener('click', async () => { try { renderStudio(await api('studio/state')); } catch (error) { studioNotice(error.message, true); } });
$('librarySearch').addEventListener('input', () => renderLibrary(true));
$('importForm').addEventListener('submit', async event => {
  event.preventDefault(); const result = await studioAction('import', { authorized: $('aiAuthorized').checked, path: $('importPath').value.trim() }); if (result) $('importPath').value = '';
});
$('pipelineAll').addEventListener('click', async () => {
  const files = filtered(); if (!files.length || !$('aiAuthorized').checked) return studioNotice('Chọn video và xác nhận quyền xử lý.', true);
  if (!confirm(`Xếp hàng phụ đề cho toàn bộ ${files.length} video đang hiển thị?`)) return;
  await enqueueBatch(files, 'pipeline');
});
$('autoDubAll').addEventListener('click', async () => {
  const files = filtered(); if (!files.length || !$('aiAuthorized').checked) return studioNotice('Xác nhận quyền xử lý nội dung trước khi phân tích.', true);
  if (!confirm(`Phân tích và trích mẫu giọng cho ${files.length} video? Mỗi video sẽ dừng để duyệt từng speaker và xác nhận quyền trước khi clone.`)) return;
  await enqueueBatch(files, 'dub-auto');
});
async function enqueueBatch(files, kind) {
  let success = 0, fail = 0; studioBusy = true;
  for (const file of files) { try { await api('studio/enqueue', { ...studioOpts(), media: file.id, kind }); success++; } catch { fail++; } }
  studioBusy = false; studioNotice(`Đã xếp hàng ${success}, bỏ qua/lỗi ${fail}.`, fail > 0); renderStudio(await api('studio/state'));
}
$('editorVariant').addEventListener('change', loadSrt); $('loadSubtitle').addEventListener('click', loadSrt);
$('saveSubtitle').addEventListener('click', async () => {
  if (!editorId) return; const file = studioState?.library.find(f => f.id === editorId), variant = $('editorVariant').value;
  const replace = Boolean(file?.[variant]); if (replace && !confirm('Thay thế phụ đề hiện có?')) return;
  const result = await studioAction('save', { authorized: $('aiAuthorized').checked, media: editorId, variant, text: $('subtitleText').value, replace });
  if (result) { $('srtDownload').href = subtitleUrl(editorId, variant); studioNotice('Đã lưu SRT. Mở lại preview để cập nhật track.'); }
});
$('importSrt').addEventListener('change', async event => { const file = event.target.files[0]; if (file) { if (file.size > 2_000_000) return studioNotice('SRT quá lớn.', true); $('subtitleText').value = await file.text(); } event.target.value = ''; });
$('refreshSpeakerReview').addEventListener('click', () => speakerReview && openSpeakerReview(speakerReview.job.id));
$('saveDubTimeline').addEventListener('click', saveDubTimeline);
$('continueAutoDub').addEventListener('click', async () => {
  if (!speakerReview) return;
  const result = await studioAction('dub/continue', { authorized: $('aiAuthorized').checked, voiceAuthorized: $('aiVoiceAuthorized').checked, jobId: speakerReview.job.id });
  if (result) { $('speakerReviewPanel').hidden = true; studioNotice('Đã đưa job vào hàng đợi tổng hợp.'); }
});
refreshStudio();
