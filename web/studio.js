// Shares the local authenticated API and DOM helpers in app.js.
let studioState = null, editorId = null, studioBusy = false, libraryKey = '', speakerReview = null;
let reviewDraftTimer = null, reviewDraftDirty = false, reviewDraftSaving = false, reviewDraftRevision = 0;
const selectedBatchMedia = new Set();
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
  ttsMode: $('aiTtsMode').value,
  voiceSample: $('aiVoiceSample').value.trim(),
  voiceText: $('aiVoiceText').value.trim(),
});
const asset = (id, variant = 'video', download = false) => '/api/studio/asset?' + new URLSearchParams({ id, variant, ...(download ? { download: '1' } : {}) });
const subtitleUrl = (id, variant, vtt = false) => '/api/studio/subtitle?' + new URLSearchParams({ id, variant, ...(vtt ? { vtt: '1' } : {}) });
function btn(text, fn) { const button = elem('button', text, 'secondary mini'); button.addEventListener('click', fn); return button; }
function link(text, url, name) { const a = elem('a', text, 'secondary mini'); a.href = url; a.download = name; return a; }
const draftFields = ['cueId','sourceCueId','originalIndex','start','end','sourceText','text','speakerId','speakerConfirmed','speakerConfidenceStatus','qualityIssues','qualityReviewed','qualityReviewExplicit','groundTruthReviewed','groundTruthStatus','groundTruthSpeakerId','translationProposal','translationProposalApplied','translationSplit','draftSplitKind','overlapConfirmed','isDraftNew','createdFromMissingCue','draftEvidence','asrEvidence'];
const reviewDraftKey = jobId => `studio-review-draft:${jobId}`;
function draftCuePayload(cue) { return Object.fromEntries(draftFields.filter(key => Object.hasOwn(cue, key)).map(key => [key, cue[key]])); }
function setReviewDraftStatus(text, dirty = reviewDraftDirty) {
  const status = $('reviewDraftStatus'); if (!status) return;
  status.textContent = text; status.classList.toggle('warning', dirty); status.classList.toggle('success', !dirty);
}
function syncCueFromRow(row) {
  if (!speakerReview) return null;
  const cue = speakerReview.cues.find(item => item.cueId === row.dataset.cueId);
  if (!cue) return null;
  const value = field => row.querySelector(`[data-field="${field}"]`);
  const number = input => input?.value === '' || !input ? null : Number(input.value);
  cue.start = number(value('start')); cue.end = number(value('end'));
  cue.sourceText = value('sourceText')?.value ?? cue.sourceText ?? '';
  cue.text = value('text')?.value ?? cue.text ?? '';
  cue.speakerId = value('speakerId')?.value || null;
  cue.speakerConfirmed = value('speakerConfirmed')?.checked === true;
  cue.qualityReviewed = value('qualityReviewed')?.checked === true;
  cue.qualityReviewExplicit = value('qualityReviewed')?.dataset.explicit === '1';
  cue.groundTruthReviewed = value('groundTruthReviewed')?.checked === true;
  cue.groundTruthStatus = cue.groundTruthReviewed ? value('groundTruthStatus')?.value || 'pending' : 'pending';
  cue.groundTruthSpeakerId = cue.groundTruthReviewed && cue.groundTruthStatus === 'speaker' ? value('groundTruthSpeakerId')?.value || null : null;
  cue.translationProposalApplied = row.dataset.proposalApplied === '1';
  cue.overlapConfirmed = value('overlapConfirmed')?.checked === true;
  return cue;
}
function syncReviewDraftFromDOM() { for (const row of $('dubTimeline')?.rows || []) syncCueFromRow(row); }
function reviewDraftPayload() {
  syncReviewDraftFromDOM();
  const speakerModels = Object.fromEntries([...( $('speakerCards')?.children || [])].map(card => [card.dataset.speakerId, card.querySelector('[data-speaker-model]')?.value || 'auto']));
  return { jobId: speakerReview.job.id, cues: speakerReview.cues.map(draftCuePayload), speakerModels };
}
function saveLocalReviewDraft(payload) {
  try { localStorage.setItem(reviewDraftKey(payload.jobId), JSON.stringify({ ...payload, savedAt: new Date().toISOString() })); } catch {}
}
function restoreLocalReviewDraft(review) {
  let local; try { local = JSON.parse(localStorage.getItem(reviewDraftKey(review.job.id)) || 'null'); } catch { local = null; }
  const serverTime = Date.parse(review.reviewDraft?.updatedAt || '') || 0, canonicalTime = Date.parse(review.timelineUpdatedAt || '') || 0, localTime = Date.parse(local?.savedAt || '') || 0;
  if (!Array.isArray(local?.cues) || localTime <= Math.max(serverTime, canonicalTime)) {
    if (Array.isArray(review.reviewDraft?.cues)) saveLocalReviewDraft({ jobId: review.job.id, cues: review.reviewDraft.cues, speakerModels: review.reviewDraft.speakerModels || {} });
    else if (local) { try { localStorage.removeItem(reviewDraftKey(review.job.id)); } catch {} }
    reviewDraftDirty = false; setReviewDraftStatus(serverTime ? `Nháp đã khôi phục từ máy chủ (${new Date(serverTime).toLocaleString()}).` : canonicalTime ? `Timeline chính thức đã lưu ${new Date(canonicalTime).toLocaleString()}; đã bỏ bản nháp cũ hơn.` : 'Nháp được tự lưu khi bạn chỉnh nội dung.', false); return;
  }
  const base = review.cues, byId = new Map(base.map(cue => [cue.cueId, cue]));
  review.cues = local.cues.map(item => {
    const existing = byId.get(item.cueId) || (!item.isDraftNew ? base[Number(item.originalIndex)] : null);
    if (!existing && item.isDraftNew) return item;
    if (!existing) return null;
    return { ...existing, ...item, evaluationBaseline: existing.evaluationBaseline, modelSuggestedSpeakerId: existing.modelSuggestedSpeakerId, modelConfidenceStatus: existing.modelConfidenceStatus, asrEvidence: existing.asrEvidence, hybridEvidence: existing.hybridEvidence };
  }).filter(Boolean);
  review.draftSpeakerModels = local.speakerModels || {};
  reviewDraftDirty = true; reviewDraftRevision++; setReviewDraftStatus('Đã khôi phục nháp mới hơn từ trình duyệt; đang lưu lại vào checkpoint.', true);
}
function markReviewDraftDirty() {
  if (!speakerReview || speakerReview.job.status !== 'needs_review') return;
  reviewDraftDirty = true; reviewDraftRevision++;
  const payload = reviewDraftPayload(); saveLocalReviewDraft(payload);
  setReviewDraftStatus('Có thay đổi chưa lưu chính thức · tự lưu nháp trong giây lát…', true);
  clearTimeout(reviewDraftTimer); reviewDraftTimer = setTimeout(() => { void persistReviewDraft(); }, 450);
}
async function persistReviewDraft(force = false) {
  if (!speakerReview || (!reviewDraftDirty && !force)) return true;
  if (reviewDraftSaving) { await new Promise(resolve => setTimeout(resolve, 30)); return persistReviewDraft(force); }
  reviewDraftSaving = true; const revision = reviewDraftRevision, payload = reviewDraftPayload(); saveLocalReviewDraft(payload);
  setReviewDraftStatus('Đang tự lưu nháp vào checkpoint…', true);
  try {
    const saved = await api('studio/review-draft/save', { ...payload, authorized: $('aiAuthorized').checked });
    if (revision === reviewDraftRevision) {
      reviewDraftDirty = false;
      if (saved.reviewDraft?.updatedAt) speakerReview.reviewDraft = saved.reviewDraft;
      setReviewDraftStatus(`Nháp đã tự lưu ${new Date(saved.reviewDraft?.updatedAt || Date.now()).toLocaleTimeString()} · chưa áp dụng vào timeline chính thức.`, false);
    } else {
      setReviewDraftStatus('Có chỉnh sửa mới trong lúc lưu; đang lưu tiếp…', true);
      clearTimeout(reviewDraftTimer); reviewDraftTimer = setTimeout(() => { void persistReviewDraft(); }, 50);
    }
    return true;
  } catch (error) {
    reviewDraftDirty = true; setReviewDraftStatus(`Chưa lưu được vào checkpoint: ${error.message}. Bản sao tạm còn trong trình duyệt.`, true); return false;
  } finally { reviewDraftSaving = false; }
}
window.addEventListener('beforeunload', event => { if (reviewDraftDirty) { event.preventDefault(); event.returnValue = ''; } });
function newBatchId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40; bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return [...bytes].map((value, index) => `${[4, 6, 8, 10].includes(index) ? '-' : ''}${value.toString(16).padStart(2, '0')}`).join('');
}
function filtered() { const q = $('librarySearch').value.toLowerCase(); return (studioState?.library || []).filter(f => f.id.toLowerCase().includes(q)); }
function selectedBatchFiles() { return filtered().filter(file => selectedBatchMedia.has(file.id)); }
function updateBatchSelectionSummary() {
  const count = selectedBatchFiles().length;
  $('batchSelectionSummary').textContent = count ? `${count} video trong bộ lọc được chọn cho batch.` : 'Chọn nhiều video, hoặc lọc thư mục series rồi chạy batch cho các video đang hiển thị.';
}

function renderLibrary(force = false) {
  const items = filtered(), key = JSON.stringify(items);
  if (key === libraryKey && !force) return;
  libraryKey = key;
  const list = $('library'); list.replaceChildren();
  updateBatchSelectionSummary();
  $('libraryCount').textContent = `${items.length}/${studioState?.library.length || 0} video · ${studioState?.root || ''}`;
  if (!items.length) list.append(elem('div', 'Chưa có video phù hợp.', 'empty'));
  for (const file of items) {
    const card = elem('article', undefined, 'media-card');
    const selection = document.createElement('input'); selection.type = 'checkbox'; selection.className = 'batch-select'; selection.checked = selectedBatchMedia.has(file.id);
    selection.addEventListener('change', () => { if (selection.checked) selectedBatchMedia.add(file.id); else selectedBatchMedia.delete(file.id); updateBatchSelectionSummary(); });
    const selectionLabel = elem('label', undefined, 'quality-confirm'); selectionLabel.append(selection, document.createTextNode(' Chọn video vào batch')); card.append(selectionLabel);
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
  if (state.platform === 'linux' && studioState?.platform !== 'linux') {
    for (const option of $('aiWhisper').options) {
      const model = option.value;
      option.value = model;
      option.textContent = model.replace('mlx-community/whisper-', 'Faster Whisper ').replace(/-mlx$/, '');
    }
    $('aiTts').querySelector('[value="linh"]')?.remove();
    $('aiTts').options[0].textContent = 'VoxCPM2 GGUF Q8 (clone mẫu giọng)';
    for (const option of $('aiTtsMode').options) {
      option.textContent = option.value === 'fast' ? 'Fast — Q8 / 5 bước' :
        option.value === 'quality' ? 'Quality — Q8 / 7 bước' : 'Adaptive — mặc định Q8 / 7 bước';
    }
  }
  studioState = state; renderLibrary();
  const pauseButton = $('studioQueuePause');
  pauseButton.textContent = state.queuePaused ? 'Tiếp tục hàng đợi AI' : 'Tạm dừng sau tác vụ đang chạy';
  pauseButton.disabled = !state.queuePaused && !state.active && !(state.jobs || []).some(job => job.status === 'queued');
  const batches = $('studioBatchProgress'); batches.replaceChildren();
  for (const batch of state.batches || []) {
    const ready = batch.done + batch.needsReview;
    const summary = elem('p', `Batch ${batch.id.slice(0, 8)} · ${ready}/${batch.total} tập đã phân tích xong · ${batch.needsReview} chờ duyệt · ${batch.done} xuất xong · ${batch.running} đang chạy · ${batch.queued} chờ · ${batch.failed} lỗi · ${batch.canceled} đã hủy`, 'muted');
    batches.append(summary);
    for (const failure of batch.failures || []) batches.append(elem('p', `${failure.media}: ${failure.reason}`, 'notice error'));
  }
  if (!(state.batches || []).length) batches.append(elem('p', 'Batch chọn từ các video đang hiển thị trong thư viện; dùng ô tìm kiếm để lọc một thư mục series.', 'muted'));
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
    if (reviewDraftDirty && !['review-draft/save','timeline/save'].includes(path)) {
      const savedDraft = await persistReviewDraft();
      if (!savedDraft) return null;
    }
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
  const labels = { mlxWhisper: 'MLX Whisper', ollama: 'Ollama / Qwen3 8B', demucs: 'Demucs', pyannote: 'Pyannote Community-1', speechbrain: 'SpeechBrain ECAPA', voxcpm2: 'VoxCPM2 MLX 4-bit', voxcpm2EightBit: 'VoxCPM2 MLX 8-bit (tùy chọn)', ffmpeg: 'FFmpeg / FFprobe' };
  if (health.platform === 'linux') Object.assign(labels, { mlxWhisper: 'Faster Whisper', voxcpm2: 'VoxCPM2 GGUF Q8' });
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
    const required = ['mlxWhisper', 'ollama', 'demucs', 'pyannote', 'speechbrain', 'voxcpm2', 'ffmpeg'];
    $('aiHealth').textContent = required.every(key => health.engines?.[key]?.ready) ? 'Các engine mặc định đã được inference kiểm chứng.' : 'Trạng thái từng engine ở bên dưới; READY chỉ sau inference thành công.';
    const dataList = $('aiModels'); dataList.replaceChildren();
    for (const name of health.models || []) { const option = elem('option'); option.value = name; dataList.append(option); }
  } catch (error) { studioNotice(error.message, true); }
}

function voiceReferenceSummary(audit) {
  if (audit?.generation_calls === 0 && audit.cache_hits > 0) return 'Dùng lại âm thanh đã lưu cho mẫu giọng này';
  return audit?.reference_audio_passed_to_model && audit?.reference_text_passed_to_model
    ? 'Đã gửi mẫu giọng và transcript cho VoxCPM2' : 'Chưa xác minh được mẫu giọng và transcript';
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
        verification.textContent = `ECAPA cosine ${Number.isFinite(similarity) ? similarity.toFixed(3) : 'không có'} · ${voiceReferenceSummary(passed)}. Điểm này chỉ để tham khảo; hãy nghe preview để xác nhận.`;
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
    card.dataset.speakerId = speaker.speakerId;
    card.append(elem('h3', `${speaker.speakerId} · ${speaker.turnCount} lượt nói`));
    const modelLabel = elem('label', 'Model clone cho speaker này');
    const modelSelect = elem('select'); modelSelect.dataset.speakerModel = 'true';
    modelSelect.append(new Option('Theo chế độ chung', 'auto'), new Option('VoxCPM2 4-bit', '4bit'), new Option('VoxCPM2 8-bit', '8bit'));
    if (studioState?.platform === 'linux') {
      modelSelect.options[1].textContent = '4-bit chỉ dùng trên Mac — chọn Auto';
      modelSelect.options[1].disabled = true;
      modelSelect.options[2].textContent = 'VoxCPM2 GGUF Q8';
    }
    modelSelect.value = review.draftSpeakerModels?.[speaker.speakerId] || review.reviewDraft?.speakerModels?.[speaker.speakerId] || speaker.model || 'auto'; modelSelect.addEventListener('change', markReviewDraftDirty); modelLabel.append(modelSelect); card.append(modelLabel);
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
              cloneResult.textContent = `ECAPA ${Number.isFinite(similarity) ? similarity.toFixed(3) : '—'} · ${result.metrics?.elapsed_seconds ?? '—'}s · ${voiceReferenceSummary(ref)}. Hãy nghe cả mẫu gốc và clone; ECAPA không tự quyết định chất lượng.`;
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
            row.append(elem('p', `${voiceReferenceSummary(audit)}. Điểm chỉ hỗ trợ chọn mẫu; hãy nghe cả audio gốc và clone.`, 'muted'));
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
    const centroid = speaker.seriesMatchSuggestions?.[0];
    if (speaker.assignment?.status === 'needs_review' && speaker.assignment.profile_id) matches.value = speaker.assignment.profile_id;
    else if (centroid?.profileId) matches.value = centroid.profileId;
    if (centroid) card.append(elem('p', `Đối chiếu series: ${centroid.sampleCount} mẫu đã duyệt tên “${centroid.characterName}” · ECAPA centroid ${centroid.score.toFixed(3)}. Gợi ý này chưa xác nhận speaker và không tự dùng để clone.`, 'muted'));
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

const groundTruthStatusLabels = { pending: 'Chưa duyệt', speaker: 'Một speaker', overlap: 'Chồng lời', no_speech: 'Không có lời nói', unclear: 'Không rõ', untracked: 'Speaker ngoài danh sách' };
function groundTruthStats(cues) {
  const counts = Object.fromEntries(Object.keys(groundTruthStatusLabels).map(status => [status, 0]));
  let reviewed = 0, speakerLabels = 0, incompleteSpeakerLabels = 0, correct = 0, predicted = 0;
  const confusion = {};
  for (const cue of cues) {
    const isReviewed = cue.groundTruthReviewed === true;
    const status = isReviewed ? (cue.groundTruthStatus || 'pending') : 'pending';
    counts[status] = (counts[status] || 0) + 1;
    if (!isReviewed || status === 'pending') continue;
    reviewed++;
    if (status !== 'speaker') continue;
    const gold = cue.groundTruthSpeakerId || '';
    if (!gold) { incompleteSpeakerLabels++; continue; }
    speakerLabels++;
    const model = cue.modelSuggestedSpeakerId || 'UNMAPPED';
    if (model !== 'UNMAPPED') predicted++;
    if (model === gold) correct++;
    confusion[gold] ||= {};
    confusion[gold][model] = (confusion[gold][model] || 0) + 1;
  }
  return { total: cues.length, reviewed, pending: Math.max(0, cues.length - reviewed), counts, speakerLabels, incompleteSpeakerLabels, correct, predicted, accuracy: speakerLabels ? correct / speakerLabels : null, coverage: speakerLabels ? predicted / speakerLabels : null, confusion };
}

function timelineGroundTruthDraft() {
  if (!speakerReview) return [];
  return [...$('dubTimeline').rows].map(row => {
    const cue = speakerReview.cues[Number(row.dataset.index)] || {};
    const reviewed = row.querySelector('[data-field="groundTruthReviewed"]')?.checked === true;
    const status = reviewed ? row.querySelector('[data-field="groundTruthStatus"]')?.value || 'pending' : 'pending';
    return { ...cue, cueId: row.dataset.cueId, start: Number(row.querySelector('[data-field="start"]').value), end: Number(row.querySelector('[data-field="end"]').value), groundTruthReviewed: reviewed, groundTruthStatus: status, groundTruthSpeakerId: status === 'speaker' ? row.querySelector('[data-field="groundTruthSpeakerId"]')?.value || null : null };
  });
}

function updateGroundTruthSummary() {
  if (!speakerReview) return;
  const stats = groundTruthStats(timelineGroundTruthDraft());
  const changedBaseline = timelineGroundTruthDraft().some(c => c.evaluationBaseline && (c.cueId!==c.evaluationBaseline.cueId || c.start!==c.evaluationBaseline.start || c.end!==c.evaluationBaseline.end || (c.sourceText??'')!==c.evaluationBaseline.sourceText));
  const accuracy = changedBaseline ? 'baseline đã thay đổi' : stats.accuracy === null ? 'chưa có nhãn speaker' : `${stats.correct}/${stats.speakerLabels} (${(stats.accuracy * 100).toFixed(1)}%)`;
  const coverage = stats.coverage === null ? '—' : `${stats.predicted}/${stats.speakerLabels} (${(stats.coverage * 100).toFixed(1)}%)`;
  $('groundTruthSummary').textContent = `Đã nghe ${stats.reviewed}/${stats.total} · một speaker ${stats.counts.speaker} · chồng lời ${stats.counts.overlap} · không lời ${stats.counts.no_speech} · không rõ ${stats.counts.unclear} · speaker ngoài danh sách ${stats.counts.untracked} · nhãn speaker thiếu ID ${stats.incompleteSpeakerLabels} · model accuracy ${accuracy} · model coverage ${coverage}.`;
  $('exportGroundTruth').disabled = changedBaseline || stats.pending > 0 || stats.incompleteSpeakerLabels > 0 || stats.total === 0;
}

function renderTimeline(review) {
  const body = $('dubTimeline'); body.replaceChildren();
  const speakerIds = review.speakers.map(s => s.speakerId);
  const filter = $('reviewFilter')?.value || 'all';
  for (const [index, cue] of review.cues.entries()) {
    const confidenceStatus = cue.speakerConfidenceStatus || 'LOW_CONFIDENCE';
    const row = elem('tr');
    row.dataset.proposalApplied = cue.translationProposalApplied === true ? '1' : '0';
    const time = cell(row); const start = elem('input'); start.type = 'number'; start.step = '0.01'; start.min = '0'; start.value = cue.start; start.dataset.field = 'start';
    const end = elem('input'); end.type = 'number'; end.step = '0.01'; end.min = '0'; end.value = cue.end; end.dataset.field = 'end';
    const sourceAudio = elem('audio'); sourceAudio.controls = true; sourceAudio.preload = 'none'; sourceAudio.title = 'Audio nguồn';
    const vocalsAudio = elem('audio'); vocalsAudio.controls = true; vocalsAudio.preload = 'none'; vocalsAudio.title = 'Demucs vocals';
    const refreshCueAudio = () => {
      const a = Number(start.value), z = Number(end.value);
      for (const [audio, track] of [[sourceAudio,'source'],[vocalsAudio,'vocals']]) {
        if (!Number.isFinite(a) || !Number.isFinite(z) || z <= a) { audio.removeAttribute('src'); continue; }
        audio.src = `/api/studio/cue-audio?${new URLSearchParams({job:review.job.id,index:String(cue.originalIndex ?? ''),start:String(a),end:String(z),track})}`;
      }
    };
    refreshCueAudio();
    time.append(start, document.createTextNode(' → '), end, elem('small', `${cue.sourceCueId || `source-${index + 1}`} · ${cue.cueId || `cue-${index}`}`, 'muted'), elem('small', 'Nghe audio nguồn', 'muted'), sourceAudio, elem('small', 'Nghe Demucs vocals', 'muted'), vocalsAudio);
    const source = cell(row); source.className = 'cue-source-stack';
    source.append(elem('small', 'Transcript nguồn · chỉnh được', 'muted'));
    const sourceText = elem('textarea'); sourceText.value = cue.sourceText || ''; sourceText.dataset.field = 'sourceText'; sourceText.rows = 2; sourceText.setAttribute('aria-label', `Transcript nguồn ${cue.sourceCueId || index + 1}`); source.append(sourceText);
    const asr = cue.asrEvidence || {}, sourceAsr = (asr.source || []).slice(0, 3), vocalsAsr = (asr.vocals || []).slice(0, 3);
    const asrDetails = document.createElement('details'); asrDetails.className = 'cue-evidence';
    const sourceCandidate = sourceAsr[0]?.transcript || 'Chưa có lượt ASR chọn lọc';
    const vocalsCandidate = vocalsAsr[0]?.transcript || 'Chưa có lượt ASR vocals chọn lọc';
    asrDetails.append(elem('summary', `ASR gốc: ${sourceCandidate} · ASR vocals: ${vocalsCandidate}`));
    for (const [label, rows] of [['Audio gốc', sourceAsr], ['Demucs vocals', vocalsAsr]]) {
      const part = elem('div'); part.append(elem('strong', label));
      if (!rows.length) part.append(elem('p', 'Chưa có bằng chứng ASR cho đoạn này.', 'muted'));
      for (const result of rows) part.append(elem('p', `${Number(result.start).toFixed(2)}–${Number(result.end).toFixed(2)}s: ${result.transcript}`));
      asrDetails.append(part);
    }
    if (cue.hybridEvidence) asrDetails.append(elem('p', `So khớp transcript nguồn/vocals ${Math.round((cue.hybridEvidence.transcriptAgreement || 0) * 100)}% · VAD ${Math.round((cue.hybridEvidence.vadCoverage || 0) * 100)}% · ${cue.hybridEvidence.decision}${cue.hybridEvidence.conflict ? ' · mâu thuẫn' : ''}`));
    source.append(asrDetails);
    const who = cell(row); const select = elem('select'); select.dataset.field = 'speakerId'; select.append(new Option('Chưa xác định', ''));
    for (const id of speakerIds) select.append(new Option(id, id)); select.value = cue.speakerId || cue.suggestedSpeakerId || ''; who.append(select);
    let proposalQualityBox = null, proposalQualityInput = null;
    const text = cell(row); text.className = 'cue-translation-stack'; text.append(elem('small', 'Bản dịch hiện tại · có thể sửa', 'muted'));
    const textarea = elem('textarea'); textarea.value = cue.text; textarea.dataset.field = 'text'; textarea.rows = 2; textarea.title = cue.sourceText || ''; text.append(textarea);
    const proposal = cue.translationProposal;
    if (proposal?.segments?.length) {
      const box = elem('div', undefined, 'cue-proposal'); const splitLabel = proposal.split ? `Đề xuất V2 tách ${proposal.segments.length} đoạn` : 'Đề xuất bản dịch review V2';
      box.append(elem('strong', splitLabel));
      for (const [proposalIndex, segment] of proposal.segments.entries()) box.append(elem('p', `${proposal.split ? `Đoạn ${proposalIndex + 1} · ` : ''}${segment.text} · ${Number(segment.start).toFixed(2)}–${Number(segment.end).toFixed(2)}s${proposal.split ? ` · nguồn: ${segment.sourceText}` : ''}`));
      if (proposal.reasons?.length) box.append(elem('p', `Cần kiểm tra: ${proposal.reasons.join(', ')}`, 'notice warning'));
      if (!proposal.split) box.append(btn('Dùng bản dịch V2', () => {
        textarea.value = proposal.segments[0].text; row.dataset.proposalApplied = '1';
        if (proposal.timestampMatches) { start.value = proposal.segments[0].start; end.value = proposal.segments[0].end; }
        if (proposalQualityBox) proposalQualityBox.hidden = false;
        if (proposalQualityInput) { proposalQualityInput.checked = false; proposalQualityInput.dataset.explicit = '0'; }
        syncCueFromRow(row); markReviewDraftDirty();
        refreshApproval();
        if (!proposal.timestampMatches) studioNotice('Đã điền bản dịch V2; timestamp lệch nên giữ nguyên thời gian hiện tại để review riêng.');
      }));
      else if (cue.translationProposalApplied) box.append(elem('p', 'Split V2 đã được áp dụng vào các dòng đang review.'));
      else box.append(btn(proposal.applicable ? 'Áp dụng split V2 để review' : 'Split V2 chưa đủ điều kiện', () => {
        if (!proposal.applicable) return studioNotice('Split V2 không khớp đủ transcript nguồn hoặc timestamp nằm ngoài cue gốc.', true);
        const children = proposal.segments.map((segment, splitIndex) => ({ ...cue, cueId: `${cue.cueId || `cue-${index}`}:split-${splitIndex}`, originalIndex: cue.originalIndex ?? index, sourceCueId: cue.sourceCueId, sourceText: segment.sourceText, text: segment.text, start: segment.start, end: segment.end, translationProposal: proposal, translationProposalApplied: true, translationSplit: true, qualityIssues: [...new Set([...(cue.qualityIssues || []), 'translation_split_review'])], qualityReviewed: false, qualityReviewExplicit: false, speakerConfirmed: false, speakerConfidenceStatus: 'LOW_CONFIDENCE', groundTruthReviewed: false, groundTruthStatus: 'pending', groundTruthSpeakerId: null }));
        review.cues.splice(index, 1, ...children); markReviewDraftDirty(); renderTimeline(review);
      }));
      text.append(box);
    }
    const evidence = cue.speakerEvidence;
    const evidenceLabel = evidence?.method === 'bracketed-turns' ? `turn kẹp ${evidence.beforeGap}s / ${evidence.afterGap}s`
      : evidence?.method === 'nearest-turn' ? `turn gần ${evidence.gap}s`
        : evidence?.method === 'speaker-embedding' ? `ECAPA ${Math.round((evidence.score || 0) * 100)}%`
          : `độ phủ ${Math.round((cue.confidence || 0) * 100)}%`;
    const statusLabel = confidenceStatus === 'HIGH_CONFIDENCE' ? 'HIGH_CONFIDENCE · tự ghép'
      : confidenceStatus === 'MEDIUM_CONFIDENCE' ? 'MEDIUM_CONFIDENCE · cần xác nhận'
        : 'LOW_CONFIDENCE · cần review';
    const reasonLabels = { overlapping_speech: 'có lời chồng', temporal_embedding_conflict: 'thời gian và embedding lệch nhau', no_diarized_speech: 'Pyannote không tìm thấy lượt nói', low_temporal_coverage: 'độ phủ thời gian thấp', speaker_change_or_ambiguous: 'có thể đổi speaker trong câu', nearest_speech_turn: 'speaker ở lượt nói gần nhất', same_speaker_brackets_caption: 'cùng speaker ở trước và sau', embedding_suggestion_requires_confirmation: 'embedding chỉ là gợi ý', split_at_word_level_speaker_change_requires_review: 'tự tách tại ranh giới từ; cần xác nhận bản dịch' };
    const hybrid = cue.hybridEvidence;
    const hybridLabel = hybrid ? `Hybrid · transcript nguồn ${Math.round((hybrid.sourceTranscriptSimilarity || 0) * 100)}% / vocals ${Math.round((hybrid.vocalsTranscriptSimilarity || 0) * 100)}% · ECAPA nguồn ${hybrid.sourceEmbedding ? `${hybrid.sourceEmbedding.speakerId} ${hybrid.sourceEmbedding.score.toFixed(3)}` : '—'} / vocals ${hybrid.vocalsEmbedding ? `${hybrid.vocalsEmbedding.speakerId} ${hybrid.vocalsEmbedding.score.toFixed(3)}` : '—'} · ${hybrid.decision}${hybrid.conflict ? ' (mâu thuẫn, cần review)' : ''}` : '';
    const visualLabel = cue.visualTrackCandidates?.length ? `Active speaker hình ảnh (ẩn danh): ${cue.visualTrackCandidates.map(x => `${x.trackId} ${Math.round(x.coverage * 100)}%`).join(', ')} — chưa ánh xạ nhân vật` : '';
    const flags = [`Model đề xuất: ${cue.modelSuggestedSpeakerId || 'không có'}`, statusLabel, cue.overlap ? 'Chồng lời — cần tách' : '', reasonLabels[cue.speakerConfidenceReason] || cue.speakerConfidenceReason || '', evidenceLabel, hybridLabel, visualLabel, `${Math.round((cue.confidence || 0) * 100)}%`].filter(Boolean);
    const state = cell(row, flags.join(' · '));
    const approved = document.createElement('input'); approved.type = 'checkbox'; approved.dataset.field = 'speakerConfirmed'; approved.checked = cue.speakerConfirmed === true; approved.disabled = !select.value || confidenceStatus === 'HIGH_CONFIDENCE';
    const approveLabel = elem('label', undefined, 'quality-confirm'); approveLabel.append(approved, document.createTextNode(' Tôi đã nghe câu gốc và xác nhận speaker này.')); state.append(approveLabel);
    const overlapConfirmed = document.createElement('input'); overlapConfirmed.type = 'checkbox'; overlapConfirmed.dataset.field = 'overlapConfirmed'; overlapConfirmed.checked = cue.overlapConfirmed === true;
    const overlapLabel = elem('label', undefined, 'quality-confirm'); overlapLabel.append(overlapConfirmed, document.createTextNode(' Tôi đã nghe và xác nhận cue này chồng lời có chủ đích.')); state.append(overlapLabel);
    const refreshApproval = () => { const unchanged = select.value === (cue.speakerId || '') && Number(start.value) === cue.start && Number(end.value) === cue.end; approved.disabled = !select.value || (unchanged && confidenceStatus === 'HIGH_CONFIDENCE'); approved.checked = false; };
    select.addEventListener('change', refreshApproval); start.addEventListener('change', refreshApproval); end.addEventListener('change', refreshApproval);
    const groundTruth = elem('div', undefined, 'ground-truth-controls');
    const reviewed = document.createElement('input'); reviewed.type = 'checkbox'; reviewed.dataset.field = 'groundTruthReviewed'; reviewed.checked = cue.groundTruthReviewed === true;
    const reviewedLabel = elem('label', undefined, 'quality-confirm'); reviewedLabel.append(reviewed, document.createTextNode(' Đã nghe và duyệt nhãn chuẩn')); groundTruth.append(reviewedLabel);
    const outcome = document.createElement('select'); outcome.dataset.field = 'groundTruthStatus'; outcome.setAttribute('aria-label', 'Nhãn ground truth');
    for (const [value, label] of Object.entries(groundTruthStatusLabels)) outcome.append(new Option(label, value));
    outcome.value = cue.groundTruthReviewed ? cue.groundTruthStatus || 'pending' : 'pending';
    const goldSpeaker = document.createElement('select'); goldSpeaker.dataset.field = 'groundTruthSpeakerId'; goldSpeaker.setAttribute('aria-label', 'Speaker ground truth');
    goldSpeaker.append(new Option('Chọn speaker sau khi nghe', ''));
    for (const id of speakerIds) goldSpeaker.append(new Option(id, id));
    goldSpeaker.value = cue.groundTruthSpeakerId || '';
    goldSpeaker.disabled = outcome.value !== 'speaker';
    const useMapping = btn('Dùng mapping đã nghe', () => { goldSpeaker.value = select.value || ''; outcome.value = 'speaker'; goldSpeaker.disabled = false; syncGroundTruthSpeaker(); updateGroundTruthSummary(); syncCueFromRow(row); markReviewDraftDirty(); });
    useMapping.title = 'Chỉ bấm sau khi đã nghe câu gốc';
    const syncGroundTruthSpeaker = () => {
      if (!reviewed.checked || outcome.value !== 'speaker' || !goldSpeaker.value) return;
      if (select.value !== goldSpeaker.value) { select.value = goldSpeaker.value; select.dispatchEvent(new Event('change')); }
      if (!approved.disabled) approved.checked = true;
    };
    const updateGold = () => { goldSpeaker.disabled = outcome.value !== 'speaker'; if (outcome.value !== 'speaker') goldSpeaker.value = ''; syncGroundTruthSpeaker(); updateGroundTruthSummary(); };
    outcome.addEventListener('change', updateGold); goldSpeaker.addEventListener('change', () => { syncGroundTruthSpeaker(); updateGroundTruthSummary(); }); reviewed.addEventListener('change', () => { syncGroundTruthSpeaker(); updateGroundTruthSummary(); });
    const confirmHeard = btn('Đã nghe: xác nhận speaker', () => {
      if (!select.value) return studioNotice('Chọn đúng speaker sau khi nghe câu gốc.', true);
      reviewed.checked = true; outcome.value = 'speaker'; goldSpeaker.disabled = false; goldSpeaker.value = select.value;
      syncGroundTruthSpeaker(); updateGroundTruthSummary(); syncCueFromRow(row); markReviewDraftDirty();
    });
    confirmHeard.title = 'Chỉ bấm sau khi nghe và xác minh đúng người nói';
    const nextReview = btn('Nghe câu chưa duyệt tiếp theo', () => {
      const rows = [...body.rows]; const pos = rows.indexOf(row);
      const next = [...rows.slice(pos + 1), ...rows.slice(0,pos)].find(r => !r.querySelector('[data-field="groundTruthReviewed"]')?.checked);
      if (!next) return studioNotice('Không còn dòng chưa đánh dấu trong bản nháp. Hãy lưu timeline.');
      for (const a of body.querySelectorAll('audio')) a.pause();
      next.scrollIntoView({block:'center'}); next.querySelector('audio')?.play().catch(() => {});
    });
    groundTruth.append(outcome, goldSpeaker, useMapping, confirmHeard, nextReview); state.append(groundTruth);
    if (cue.visualEvidence) state.append(elem('p', `ASD gợi ý ${cue.visualEvidence.speakerId} · coverage ${Math.round(cue.visualEvidence.coverage*100)}%${cue.visualEvidence.conflict?' · mâu thuẫn':''} · chưa xác nhận`, 'muted'));
    {
      proposalQualityBox=elem('div',undefined,'ground-truth-controls');
      proposalQualityBox.hidden = !cue.qualityIssues?.length && cue.translationProposalApplied !== true;
      proposalQualityBox.append(elem('p', `Cần đối chiếu: ${(cue.qualityIssues||[]).join(', ') || 'bản dịch đề xuất hoặc transcript nguồn đã sửa'}`, 'notice warning'));
      proposalQualityInput= document.createElement('input'); proposalQualityInput.type='checkbox'; proposalQualityInput.dataset.field='qualityReviewed'; proposalQualityInput.checked=cue.qualityReviewed===true;
      const label=elem('label',undefined,'quality-confirm'); label.append(proposalQualityInput,document.createTextNode(' Đã nghe và đối chiếu transcript, ASR, bản dịch và thời gian'));proposalQualityBox.append(label);
      proposalQualityInput.addEventListener('change',()=>{proposalQualityInput.dataset.explicit=proposalQualityInput.checked?'1':'0';});
      const reset=()=>{proposalQualityInput.checked=false;proposalQualityInput.dataset.explicit='0';};
      for (const control of [start,end,select,textarea]) control.addEventListener('input',reset);
      for (const control of [start,end,select,textarea]) control.addEventListener('change',reset);
      sourceText.addEventListener('input',()=>{proposalQualityBox.hidden=false;reset();});
      if (cue.timingReview) {
        const t=cue.timingReview;
        proposalQualityBox.append(elem('p',`Timing đề xuất: ${t.proposedStart} → ${t.proposedEnd} · ${t.reason}`, 'muted'));
        if (!cue.translationSplit && Number.isFinite(t.proposedStart) && Number.isFinite(t.proposedEnd) && t.proposedStart>=0 && t.proposedEnd>t.proposedStart) proposalQualityBox.append(btn('Điền timing đề xuất (chưa duyệt)',()=>{proposalQualityBox.hidden=false;start.value=t.proposedStart;end.value=t.proposedEnd;refreshApproval();reset();}));
      }
      textarea.addEventListener('input',()=>{proposalQualityBox.hidden=false;});
      start.addEventListener('input',()=>{proposalQualityBox.hidden=false;});end.addEventListener('input',()=>{proposalQualityBox.hidden=false;});
      state.append(proposalQualityBox);
    }
    if (cue.overlap && (cue.speakerIds || []).length > 1) state.append(btn('Tách dòng để sửa', () => {
      const split = cue.speakerIds.map((speakerId, splitIndex) => ({ ...cue, cueId: `${cue.cueId || `cue-${index}`}:split-${splitIndex}`, speakerId, text: '', speakerConfirmed: false, speakerConfidenceStatus: 'LOW_CONFIDENCE', groundTruthReviewed: false, groundTruthStatus: 'pending', groundTruthSpeakerId: null }));
      for (const child of split) child.draftSplitKind = 'overlap-speaker-review';
      review.cues.splice(index, 1, ...split); markReviewDraftDirty(); renderTimeline(review);
    }));
    if (review.job.status === 'done') state.append(btn('Tạo lại câu này', async () => {
      const result = await studioAction('segment/regenerate', { ...studioOpts(), jobId: review.job.id, index, start: Number(start.value), end: Number(end.value), speakerId: select.value, text: textarea.value });
      if (result) { speakerReview = null; $('speakerReviewPanel').hidden = true; studioNotice('Đang tạo lại câu và ghép lại video.'); }
    }));
    row.dataset.index = index; row.dataset.originalIndex = cue.originalIndex ?? index; row.dataset.cueId = cue.cueId || `cue-${row.dataset.originalIndex}`; row.dataset.sourceCueId = cue.sourceCueId || `source-${index + 1}`;
    for (const field of ['start','end','sourceText','speakerId','text','speakerConfirmed','qualityReviewed','groundTruthReviewed','groundTruthStatus','groundTruthSpeakerId','overlapConfirmed']) {
      const control = row.querySelector(`[data-field="${field}"]`); if (!control) continue;
      const changed = () => { if (field === 'start' || field === 'end') refreshCueAudio(); syncCueFromRow(row); markReviewDraftDirty(); };
      control.addEventListener('input', changed); control.addEventListener('change', changed);
    }
    const issues = cue.qualityIssues || [], proposalNeedsReview = cue.translationProposal && (cue.translationProposal.split || !cue.translationProposal.timestampMatches || cue.translationProposal.segments?.[0]?.text !== cue.text);
    const noSpeechReviewed = cue.groundTruthReviewed && cue.groundTruthStatus === 'no_speech';
    const speakerNeedsReview = !cue.speakerId || (!['HIGH_CONFIDENCE','MANUALLY_CONFIRMED'].includes(confidenceStatus) && cue.speakerConfirmed !== true);
    const qualityNeedsReview = issues.length > 0 && cue.qualityReviewed !== true;
    const timingNeedsReview = Boolean(cue.timingReview || cue.translationProposal?.reasons?.some(reason => reason.includes('timestamp')));
    row.hidden = filter === 'review-needed' ? !( !noSpeechReviewed && (
      speakerNeedsReview || qualityNeedsReview || timingNeedsReview || proposalNeedsReview || cue.overlap || cue.hybridEvidence?.conflict
    ))
      : filter === 'unmapped' ? !(!cue.speakerId && !noSpeechReviewed)
      : filter === 'quality' ? !(issues.length || proposalNeedsReview)
        : filter === 'timing' ? !(cue.timingReview || cue.translationProposal?.reasons?.some(reason => reason.includes('timestamp')))
          : filter === 'repeated' ? !issues.some(issue => /repeat/i.test(issue))
            : filter === 'translation' ? !cue.translationProposal : false;
    body.append(row);
  }
  updateGroundTruthSummary();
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

function renderLegacyAudit(review) {
  const root = $('legacyCueReviewRows'); root.replaceChildren();
  const rows = review.auditRows || [], filter = $('legacyAuditFilter').value;
  const repeated = review.sourceFlags || [];
  const filters = $('legacyAuditFilter').options;
  if (filters.length >= 5) {
    filters[0].text = `Tất cả ${rows.length} cue cũ`;
    filters[1].text = `ASR lặp cần nghe lại (${repeated.filter(row => (row.issues || []).includes('repeated_asr_run')).length})`;
    filters[2].text = `Độ phủ thấp (${review.auditSummary?.lowCoverage ?? 0})`;
    filters[3].text = `Nội dung đổi (${review.auditSummary?.changedLegacyContent ?? 0})`;
    filters[4].text = `Có ứng viên khớp (${rows.filter(row => row.status === 'text_and_time_candidate').length})`;
  }
  const filtered = rows.filter(row => filter === 'all' || row.status === filter || (filter === 'changed_text_review' && row.status === 'changed_text_review'));
  if (!rows.length) { root.append(elem('p', 'Không có báo cáo đối chiếu cũ/mới gắn với job này.', 'muted')); return; }
  if (filter === 'all' || filter === 'repeated_asr_run') {
    const repeatRows = repeated.filter(row => (row.issues || []).includes('repeated_asr_run'));
    root.append(elem('h4', `ASR lặp (${repeatRows.length}) · chưa kết luận là không có lời`));
    for (const repeat of repeatRows) {
      const item = elem('article', undefined, 'legacy-cue');
      item.append(elem('strong', `Cue ASR cũ ${repeat.id} · ${Number(repeat.start).toFixed(2)}–${Number(repeat.end).toFixed(2)}s · cần nghe audio`));
      item.append(elem('p', repeat.text || '(trống)'));
      const overlapping = review.cues.map((cue, index) => ({ cue, index })).filter(({cue}) => Math.min(Number(repeat.end), cue.end) - Math.max(Number(repeat.start), cue.start) > 0.01);
      const actions = elem('div', undefined, 'legacy-cue-actions');
      if (overlapping.length) for (const {cue,index} of overlapping) actions.append(btn(`Mở ${cue.sourceCueId || `source-${index + 1}`} · ASR gốc/vocals`, () => {
        $('reviewFilter').value = 'all'; renderTimeline(review);
        [...$('dubTimeline').rows].find(row => row.dataset.sourceCueId === (cue.sourceCueId || `source-${index + 1}`))?.scrollIntoView({block:'center',behavior:'smooth'});
      }));
      else actions.append(elem('span', 'Không có cue mới chồng thời gian; cần nghe trực tiếp đoạn này.', 'muted'));
      item.append(actions); root.append(item);
    }
    if (filter === 'repeated_asr_run') return;
  }
  if (filter === 'repeated_asr_run') return;
  for (const audit of filtered) {
    const item = elem('article', undefined, 'legacy-cue');
    const status = audit.status === 'low_coverage_review' ? 'Độ phủ thấp · cần nghe lại' : audit.status === 'changed_text_review' ? 'Nội dung đổi · cần đối chiếu' : 'Có ứng viên theo thời gian/nội dung';
    item.append(elem('strong', `Cue cũ ${audit.oldId} · ${Number(audit.start).toFixed(2)}–${Number(audit.end).toFixed(2)}s · ${status}`));
    item.append(elem('p', `Độ phủ ${Math.round((audit.coverage || 0) * 100)}% · khớp nội dung ${audit.textContained ? 'có' : 'chưa xác nhận'} · ${audit.text || '(trống)'}`));
    const actions = elem('div', undefined, 'legacy-cue-actions');
    const targets = (audit.newIds || []).map(id => ({ id, reason: 'ID ghép từ báo cáo đối chiếu' }));
    if (!targets.length) {
      const midpoint = (Number(audit.start) + Number(audit.end)) / 2;
      for (const [index, cue] of review.cues.entries()) {
        if (Math.min(Number(audit.end), cue.end) - Math.max(Number(audit.start), cue.start) > 0.01) targets.push({ id: index + 1, reason: 'cue hiện tại chồng thời gian; cần nghe xác nhận' });
      }
      if (!targets.length) {
        const closest = review.cues.map((cue, index) => ({ id: index + 1, gap: Math.max(0, Number(cue.start) - Number(audit.end), Number(audit.start) - Number(cue.end)) })).sort((a, b) => a.gap - b.gap)[0];
        if (closest && closest.gap <= 1.5) targets.push({ id: closest.id, reason: `cue gần nhất cách ${closest.gap.toFixed(2)}s; chỉ là gợi ý` });
      }
    }
    if (targets.length) for (const target of targets) actions.append(btn(`Mở cue mới ${target.id} · ${target.reason}`, () => {
      const sourceCueId = `source-${target.id}`, row = [...$('dubTimeline').rows].find(candidate => candidate.dataset.sourceCueId === sourceCueId);
      if (!row) { $('reviewFilter').value = 'all'; renderTimeline(review); }
      const destination = [...$('dubTimeline').rows].find(candidate => candidate.dataset.sourceCueId === sourceCueId);
      destination?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      if (!destination) studioNotice(`Không tìm thấy cue mới ${target.id} để mở.`, true);
    }));
    else actions.append(elem('span', 'Không có cue mới ghép theo thời gian. Cần đối chiếu âm thanh gốc ở đoạn này.', 'muted'));
    item.append(actions); root.append(item);
  }
  if (!filtered.length) root.append(elem('p', 'Không có cue thuộc bộ lọc này.', 'muted'));
}

function parseReviewTime(value) {
  const match = /^(\d{2,}):(\d{2}):(\d{2})[,.](\d{1,3})$/.exec(String(value).trim());
  if (!match) throw Error('Timestamp trong SRT review V2 không hợp lệ.');
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(`0.${match[4].padEnd(3, '0')}`);
}
function parseReviewSrt(text) {
  const blocks = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim().split(/\n\s*\n/);
  return blocks.map(block => {
    const lines = block.split('\n'), id = Number(lines.shift()?.trim()), timing = /^(\S+)\s+-->\s+(\S+)$/.exec(lines.shift()?.trim() || '');
    if (!Number.isInteger(id) || id < 1 || !timing || !lines.join('\n').trim()) throw Error('SRT review V2 thiếu cue ID, thời gian hoặc nội dung.');
    const start = parseReviewTime(timing[1]), end = parseReviewTime(timing[2]);
    if (end <= start) throw Error(`Timestamp review V2 sai tại cue ${id}.`);
    return { id, start, end, text: lines.join('\n').trim() };
  });
}
async function importTranslationReviewFile(file) {
  if (!speakerReview || !file) return;
  if (file.size > 2_000_000) return studioNotice('File review V2 vượt giới hạn 2 MB.', true);
  try {
    if (!(await persistReviewDraft())) throw Error('Bản nháp chưa lưu được; giữ file để thử lại sau.');
    const contents = await file.text(); let groups;
    if (/\.json$/i.test(file.name)) {
      const parsed = JSON.parse(contents);
      if (parsed.jobId && parsed.jobId !== speakerReview.job.id) throw Error('File review JSON thuộc job khác.');
      groups = parsed.cues || parsed.items;
      if (!Array.isArray(groups)) throw Error('JSON cần có mảng cues với sourceCueId và segments.');
    } else {
      const imported = parseReviewSrt(contents);
      const sourceCues = speakerReview.sourceCueIndex || speakerReview.cues;
      if (imported.length !== sourceCues.length) throw Error(`SRT có ${imported.length} cue, nguồn gốc có ${sourceCues.length}; phát hiện khả năng split/gộp. Hãy import JSON có sourceCueId và segments rõ ràng.`);
      groups = imported.map((item, index) => {
        const cue = sourceCues[index];
        if (item.id !== index + 1 || !cue?.sourceCueId) throw Error(`Không ánh xạ an toàn cue ${item.id}; cần JSON gắn sourceCueId tường minh.`);
        return { sourceCueId: cue.sourceCueId, segments: [{ start: item.start, end: item.end, text: item.text }] };
      });
    }
    const result = await api('studio/translation-review/import', { authorized: $('aiAuthorized').checked, jobId: speakerReview.job.id, fileName: file.name, cues: groups });
    speakerReview = result; studioNotice(`Đã import đề xuất V2 theo sourceCueId. Bản dịch/SRT chuẩn chưa bị thay; kiểm tra cảnh báo split và timestamp trong timeline.`);
    await openSpeakerReview(result.job.id);
  } catch (error) { studioNotice(error.message, true); }
  finally { $('translationReviewFile').value = ''; }
}

function refreshMissingCueAudio() {
  const start = Number($('missingCueStart').value), end = Number($('missingCueEnd').value);
  for (const [id,track] of [['missingCueSourcePreview','source'],['missingCueVocalsPreview','vocals']]) {
    const audio = $(id);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) { audio.removeAttribute('src'); continue; }
    audio.src = `/api/studio/cue-audio?${new URLSearchParams({job:speakerReview.job.id,index:'',start:String(start),end:String(end),track})}`;
  }
}

function addMissingCueFromEvidence() {
  if (!speakerReview) return;
  const start = Number($('missingCueStart').value), end = Number($('missingCueEnd').value);
  const sourceAsr = $('missingCueSourceAsr').value.trim(), vocalsAsr = $('missingCueVocalsAsr').value.trim();
  const sourceText = $('missingCueSourceText').value.trim(), text = $('missingCueVietnamese').value.trim();
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end-start > 120) return studioNotice('Khoảng thời gian cue mới không hợp lệ.', true);
  if (!sourceAsr && !vocalsAsr) return studioNotice('Cần ASR audio gốc hoặc Demucs vocals làm bằng chứng.', true);
  if (!sourceText || !text || !$('missingCueEvidenceReviewed').checked) return studioNotice('Nhập transcript nguồn, bản dịch và xác nhận đã nghe audio.', true);
  const uuid = newBatchId(), cue = {
    cueId:`cue-added-${uuid}`, sourceCueId:`source-added-${uuid}`, originalIndex:null, isDraftNew:true,
    start, end, sourceText, text, speakerId:null, suggestedSpeakerId:null, modelSuggestedSpeakerId:null, modelConfidenceStatus:'LOW_CONFIDENCE',
    speakerConfirmed:false, speakerConfidenceStatus:'LOW_CONFIDENCE', speakerConfidenceReason:'added_asr_miss_review', confidence:0,
    qualityIssues:['added_cue_review'], qualityReviewed:false, qualityReviewExplicit:false,
    groundTruthReviewed:false, groundTruthStatus:'pending', groundTruthSpeakerId:null,
    draftEvidence:{reviewed:true,sourceTranscript:sourceAsr,vocalsTranscript:vocalsAsr},
    asrEvidence:{source:sourceAsr?[{start,end,transcript:sourceAsr}]:[],vocals:vocalsAsr?[{start,end,transcript:vocalsAsr}]:[],agreements:[]},
  };
  speakerReview.cues.push(cue); speakerReview.cues.sort((a,b)=>Number(a.start)-Number(b.start));
  $('reviewFilter').value='all'; renderTimeline(speakerReview); markReviewDraftDirty(); $('addMissingCueForm').hidden=true;
  for (const id of ['missingCueStart','missingCueEnd','missingCueSourceAsr','missingCueVocalsAsr','missingCueSourceText','missingCueVietnamese']) $(id).value=''; $('missingCueEvidenceReviewed').checked=false;
  studioNotice('Đã thêm cue vào nháp; chưa thay SRT gốc. Chọn speaker và duyệt chất lượng trước khi xuất.');
}

function renderActiveSpeakerCalibration(review) {
  const panel = $('activeSpeakerCalibration'), evidence = review.activeSpeakerReview;
  const body = $('asdCalibrationTracks'); body.replaceChildren();
  if (!evidence?.available || !evidence.tracks?.length) { panel.hidden = true; return; }
  panel.hidden = false;
  const preview = $('asdCalibrationPreview');
  if (evidence.previewAvailable) { preview.hidden = false; const url = `/api/studio/asd-preview?job=${encodeURIComponent(review.job.id)}`; if (preview.getAttribute('src') !== url) preview.src = url; }
  else preview.hidden = true;
  for (const track of evidence.tracks) {
    const card = elem('article', undefined, 'calibration-track'); card.dataset.trackId = track.trackId;
    card.append(elem('strong', track.trackId));
    const diarized = [...new Set(track.cues.map(cue => cue.diarizationSpeaker).filter(Boolean))];
    card.append(elem('p', `Cue liên quan: ${track.cues.length} · speaker audio ${diarized.join(', ') || 'chưa rõ'}${diarized.length > 1 ? ' · mâu thuẫn' : ''}`, 'muted'));
    const cueSelect = elem('select'); cueSelect.dataset.field = 'calibrationCueId';
    for (const cue of track.cues) cueSelect.append(new Option(`${cue.sourceCueId} · ${cue.start.toFixed(2)}–${cue.end.toFixed(2)}s · ${cue.diarizationSpeaker || 'speaker ?'} · coverage ${Math.round(cue.coverage * 100)}%`, cue.sourceCueId));
    card.append(elem('small', 'Đoạn calibration đã xác minh', 'muted'), cueSelect);
    const list = elem('div', undefined, 'calibration-cue-list');
    for (const cue of track.cues) {
      const item = elem('div', undefined, 'calibration-cue');
      item.append(elem('span', `${cue.sourceCueId} · ${cue.start.toFixed(2)}–${cue.end.toFixed(2)}s · độ phủ ${Math.round(cue.coverage * 100)}% · ${cue.diarizationSpeaker || 'speaker ?'} · ${cue.sourceText}`));
      item.append(btn('Xem đoạn', () => { cueSelect.value = cue.sourceCueId; if (!evidence.previewAvailable) return; preview.currentTime = Math.max(0, cue.start - Number(evidence.interval?.start || 0)); preview.play().catch(() => {}); }));
      item.dataset.sourceCueId = cue.sourceCueId; item.dataset.diarizationSpeaker = cue.diarizationSpeaker || ''; list.append(item);
    }
    card.append(list);
    const select = elem('select'); select.dataset.field = 'calibrationSpeaker'; select.append(new Option('Chọn speaker sau khi xem', ''));
    for (const speaker of review.speakers) select.append(new Option(speaker.speakerId, speaker.speakerId));
    const saved = evidence.calibrations?.[track.trackId]; if (saved) select.value = saved.speakerId;
    card.append(select);
    const confirm = document.createElement('input'); confirm.type = 'checkbox'; confirm.dataset.field = 'confirmVisualMatch'; confirm.checked = false;
    const confirmLabel = elem('label', undefined, 'quality-confirm'); confirmLabel.append(confirm, document.createTextNode(' Đã xem đoạn preview và xác nhận track này là speaker đã chọn')); card.append(confirmLabel);
    const conflict = document.createElement('input'); conflict.type = 'checkbox'; conflict.dataset.field = 'acknowledgeConflict';
    const conflictLabel = elem('label', undefined, 'quality-confirm'); conflictLabel.append(conflict, document.createTextNode(' Tôi đã nghe lại trường hợp ASD khác với speaker audio')); card.append(conflictLabel);
    const updateCalibrationConflict = () => { const selectedCue = track.cues.find(cue => cue.sourceCueId === cueSelect.value); conflictLabel.hidden = !selectedCue?.diarizationSpeaker || selectedCue.diarizationSpeaker === select.value; if (conflictLabel.hidden) conflict.checked = false; };
    select.addEventListener('change', updateCalibrationConflict); cueSelect.addEventListener('change', updateCalibrationConflict); updateCalibrationConflict();
    card.dataset.trackId = track.trackId; body.append(card);
  }
}

async function openSpeakerReview(jobId) {
  try {
    if (reviewDraftDirty && speakerReview?.job.status === 'needs_review' && !(await persistReviewDraft())) throw Error('Nháp chưa lưu được. Không tải lại review để tránh mất chỉnh sửa.');
    const review = await api('studio/speakers?job=' + encodeURIComponent(jobId));
    restoreLocalReviewDraft(review); speakerReview = review; $('speakerReviewPanel').hidden = false;
    if (!reviewDraftDirty && review.reviewDraft?.validationIssues?.length) setReviewDraftStatus(`Nháp đã lưu nhưng có ${review.reviewDraft.validationIssues.length} vấn đề cần sửa trước khi chính thức lưu timeline: ${review.reviewDraft.validationIssues.slice(0,3).map(issue=>issue.reason).join(', ')}.`, true);
    $('speakerReviewTitle').textContent = `${review.job.media} · ${review.speakers.length} speaker · ${review.cues.length} câu thoại`;
    const audit = review.auditSummary || {}, preflight = review.preflight || {};
    $('episodeReviewSummary').textContent = `Một lượt review tập: ${preflight.total || review.cues.length} cue · SRT cũ ${audit.sourceCount ?? '—'} → bản mới ${audit.translatedCount ?? '—'} · ${audit.lowCoverage ?? '—'} độ phủ thấp · ${audit.changedLegacyContent ?? '—'} cue đổi nội dung · ${audit.repeatedAsr ?? '—'} ASR lặp · ${audit.timingProposals ?? '—'} đề xuất timestamp · ${audit.changedTranslationDraft ?? '—'} bản dịch V2 đổi · ${audit.denseTranslationDraft ?? '—'} cue dày chữ · ${preflight.unmapped ?? 0} cue chưa rõ speaker · ${preflight.pendingQuality ?? 0} cờ chất lượng đang chờ · ${preflight.translationCandidates ?? 0} đề xuất dịch đã nạp.`;
    const translationReview = review.translationReview || {};
    $('translationReviewImportStatus').textContent = translationReview.status === 'available'
      ? `Review V2 đã tìm thấy cạnh video · ${translationReview.changedCount} cue đổi · ${translationReview.remainingDenseReviewCount} cue còn dày chữ · chưa tự áp dụng.`
      : translationReview.status === 'imported' ? `Đã nạp vào checkpoint lúc ${translationReview.importedAt || 'gần đây'} · ${translationReview.changedCount || 0} cue đổi · chưa thay nội dung chuẩn.`
        : translationReview.reason || 'Chọn SRT/JSON review để so sánh theo sourceCueId.';
    const benchmark = $('dubBenchmark');
    if (review.benchmark) {
      const voice = review.benchmark.voice || {};
      benchmark.hidden = false;
      const b = review.benchmark, qa = voice.post_clone_verification || {};
      const cacheHits = (voice.model_metrics || []).reduce((sum, model) => sum + (model.reference_cache_hits || 0), 0);
      const seconds = value => typeof value === 'number' ? value + 's' : '—';
      benchmark.textContent = [
        b.engine,
        'Video ' + seconds(b.outputDurationSeconds),
        'Xuất MP4 ' + seconds(b.exportElapsedSeconds),
        'Tạo giọng ' + seconds(b.voiceSynthesisElapsedSeconds),
        'Tạo mới ' + (voice.generation_calls ?? '—') + ' câu',
        'Dùng lại ' + (voice.cache_hits ?? '—') + ' câu',
        'Dùng lại đặc trưng giọng ' + cacheHits + ' lần',
        'Trộn WAV ' + seconds(voice.stage_seconds?.mix),
        'Whisper ' + seconds(b.postCloneVerificationElapsedSeconds),
        qa.review != null ? qa.review + ' câu cần duyệt' : (qa.status || 'Chưa rõ kết quả kiểm tra giọng'),
        'Ghép video ' + seconds(b.muxElapsedSeconds ?? b.renderElapsedSeconds),
        b.fullDecodeVerified ? 'Giải mã toàn bộ ' + seconds(b.fullDecodeElapsedSeconds) : 'Chưa xác minh giải mã toàn bộ',
        'RAM đỉnh Python ' + ((voice.peak_rss_bytes || 0) / 1073741824).toFixed(2) + ' GB',
        'Bộ nhớ MLX đỉnh ' + ((voice.metal_peak_bytes || 0) / 1073741824).toFixed(2) + ' GB',
      ].join(' · ');
    } else benchmark.hidden = true;
    const alignment = review.alignmentReport || {};
    const hybrid = alignment.hybrid || {};
    const counts = review.cues.reduce((summary, cue) => { const status = cue.speakerConfidenceStatus || 'LOW_CONFIDENCE'; summary[status] = (summary[status] || 0) + 1; return summary; }, {});
    const alignmentCounts = review.cues.reduce((summary, cue) => {
      const key = cue.alignment?.level === 'word' ? 'word' : cue.alignment?.level === 'neighbor-offset' ? 'neighbor' : 'unaligned';
      summary[key]++;
      return summary;
    }, { word: 0, neighbor: 0, unaligned: 0 });
    const ttsMode = { fast: 'Fast / 4-bit', quality: 'Quality / 8-bit', adaptive: 'Adaptive' }[review.job.ttsMode] || 'Fast / 4-bit';
    $('speakerAlignmentSummary').textContent = `VoxCPM2 ${ttsMode} · Whisper ${alignment.wordTimestamps || 0} mốc từ · ${alignmentCounts.word} câu căn trực tiếp · ${alignmentCounts.neighbor} câu căn theo mốc lân cận · ${alignmentCounts.unaligned} câu giữ thời gian hiện có · Pyannote exclusive: ${alignment.exclusiveDiarization ? 'có' : 'không có'} · HIGH ${counts.HIGH_CONFIDENCE || 0} · MEDIUM ${counts.MEDIUM_CONFIDENCE || 0} · LOW ${counts.LOW_CONFIDENCE || 0} · hybrid chạy lại ${hybrid.targetedAsrCues || 0} câu / ${hybrid.targetedTrackRuns || 0} lượt track · căn từ ${hybrid.targetedWordAlignments || 0} · phân tích MEDIUM ${hybrid.mediumSuggestionsAnalyzed || 0} (${hybrid.mediumEmbeddingsEligible || 0} đủ thời lượng ECAPA) · VAD ${hybrid.vadAnalyzedCues || 0} câu · mâu thuẫn cần review ${hybrid.conflictsForReview || 0} · tự xác nhận từ hybrid ${hybrid.autoConfirmedByHybrid || 0} · ngưỡng HIGH ${Number(alignment.thresholds?.high ?? 0.82).toFixed(2)} / MEDIUM ${Number(alignment.thresholds?.medium ?? 0.35).toFixed(2)}`;
    renderProfiles(review); renderSpeakerCards(review); renderSpeakerTurns(review); renderActiveSpeakerCalibration(review); renderTimeline(review); renderLegacyAudit(review);
    if (reviewDraftDirty) { clearTimeout(reviewDraftTimer); reviewDraftTimer = setTimeout(() => { void persistReviewDraft(); }, 25); }
    $('saveDubTimeline').hidden = review.job.status !== 'needs_review';
    $('continueAutoDub').hidden = review.job.status !== 'needs_review';
    $('bulkApproveSpeakers').hidden = review.job.status !== 'needs_review';
    $('bulkConfirmMedium').hidden = review.job.status !== 'needs_review';
    $('exportGroundTruth').hidden = review.job.status !== 'needs_review';
    $('continueAutoDub').textContent = review.job.tts === 'linh' ? 'Tạo video bằng giọng tổng hợp (không clone)' : 'Tiếp tục tạo video clone theo speaker';
    $('speakerReviewPanel').scrollIntoView({ behavior: 'smooth' });
  } catch (error) { studioNotice(error.message, true); }
}

async function saveDubTimeline() {
  if (!speakerReview) return null;
  syncReviewDraftFromDOM();
  if (!(await persistReviewDraft(true))) return null;
  const cues = speakerReview.cues.map(draftCuePayload).sort((a,b)=>Number(a.start)-Number(b.start)||String(a.cueId).localeCompare(String(b.cueId)));
  const speakerModels = Object.fromEntries([...$('speakerCards').children].map(card => [card.dataset.speakerId, card.querySelector('[data-speaker-model]')?.value || 'auto']));
  const result = await studioAction('timeline/save', { authorized: $('aiAuthorized').checked, jobId: speakerReview.job.id, cues, speakerModels });
  if (result) { speakerReview = result; reviewDraftDirty = false; clearTimeout(reviewDraftTimer); try { localStorage.removeItem(reviewDraftKey(result.job.id)); } catch {} renderTimeline(result); setReviewDraftStatus('Review đã được lưu vào timeline chính thức.', false); studioNotice('Đã lưu speaker timeline và SRT tiếng Việt.'); }
  return result;
}

async function exportGroundTruth() {
  if (!speakerReview) return;
  const saved = await saveDubTimeline();
  if (!saved) return;
  const stats = groundTruthStats(saved.cues);
  if (saved.cues.some(c => {const b=c.evaluationBaseline; return b && (c.cueId!==b.cueId || c.start!==b.start || c.end!==b.end || (c.sourceText??'')!==b.sourceText);})) return studioNotice('Timeline đã đổi ranh giới câu hoặc tách dòng; không xuất accuracy trên baseline khác. Dùng job gốc chưa chỉnh timing để đánh giá.', true);
  if (stats.pending || stats.incompleteSpeakerLabels) return studioNotice('Cần duyệt tất cả câu và chọn speaker cho mọi nhãn một-speaker trước khi xuất ground truth.', true);
  const report = {
    schema: 'ai-video-studio/speaker-ground-truth/v1',
    jobId: saved.job.id,
    media: saved.job.media,
    exportedAt: new Date().toISOString(),
    metrics: {
      totalCues: stats.total,
      reviewedCues: stats.reviewed,
      labels: stats.counts,
      singleSpeakerAccuracy: { correct: stats.correct, total: stats.speakerLabels, value: stats.accuracy, modelPredictionCoverage: stats.coverage },
      confusion: stats.confusion,
    },
    cues: saved.cues.map((cue, index) => ({
      cueId: cue.cueId || `cue-${index}`,
      start: cue.start,
      end: cue.end,
      sourceText: cue.sourceText || '',
      translatedText: cue.text,
      modelSpeakerId: cue.modelSuggestedSpeakerId || null,
      modelConfidenceStatus: cue.modelConfidenceStatus || null,
      modelConfidence: cue.confidence ?? null,
      humanReviewed: cue.groundTruthReviewed === true,
      humanLabel: cue.groundTruthStatus || 'pending',
      humanSpeakerId: cue.groundTruthSpeakerId || null,
      reviewedAt: cue.groundTruthReviewedAt || null,
    })),
  };
  const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob), anchor = document.createElement('a');
  const baseName = String(saved.job.media).split(/[\\/]/).pop().replace(/[^\w.-]+/g, '_');
  anchor.href = url; anchor.download = `${baseName}.speaker-ground-truth.json`; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  const accuracy = stats.accuracy === null ? 'không có câu một-speaker để chấm' : `${stats.correct}/${stats.speakerLabels} (${(stats.accuracy * 100).toFixed(1)}%)`;
  studioNotice(`Đã lưu và xuất ground truth: ${stats.total} câu · accuracy speaker đơn ${accuracy}.`);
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
  const selected = selectedBatchFiles(), files = selected.length ? selected : filtered(); if (!files.length || !$('aiAuthorized').checked) return studioNotice('Chọn video và xác nhận quyền xử lý.', true);
  if (!confirm(`Xếp hàng phụ đề cho ${selected.length ? 'các video đã chọn' : 'toàn bộ video đang hiển thị'} (${files.length})?`)) return;
  await enqueueBatch(files, 'pipeline');
});
$('autoDubAll').addEventListener('click', async () => {
  const selected = selectedBatchFiles(), files = selected.length ? selected : filtered(); if (!files.length || !$('aiAuthorized').checked) return studioNotice('Xác nhận quyền xử lý nội dung trước khi phân tích.', true);
  if (!confirm(`Phân tích và trích mẫu giọng cho ${selected.length ? 'các video đã chọn' : 'toàn bộ video đang hiển thị'} (${files.length})? Mỗi video sẽ dừng để duyệt từng speaker và xác nhận quyền trước khi clone.`)) return;
  await enqueueBatch(files, 'dub-auto');
});
async function enqueueBatch(files, kind) {
  let success = 0, fail = 0; const batchId = newBatchId(); studioBusy = true;
  for (const file of files) { try { await api('studio/enqueue', { ...studioOpts(), media: file.id, kind, batchId }); success++; } catch { fail++; } }
  studioBusy = false; studioNotice(`Batch ${batchId.slice(0, 8)}: đã xếp hàng ${success}, bỏ qua/lỗi ${fail}.`, fail > 0); renderStudio(await api('studio/state'));
}
$('editorVariant').addEventListener('change', loadSrt); $('loadSubtitle').addEventListener('click', loadSrt);
$('saveSubtitle').addEventListener('click', async () => {
  if (!editorId) return; const file = studioState?.library.find(f => f.id === editorId), variant = $('editorVariant').value;
  const replace = Boolean(file?.[variant]); if (replace && !confirm('Thay thế phụ đề hiện có?')) return;
  const result = await studioAction('save', { authorized: $('aiAuthorized').checked, media: editorId, variant, text: $('subtitleText').value, replace });
  if (result) { $('srtDownload').href = subtitleUrl(editorId, variant); studioNotice('Đã lưu SRT. Mở lại preview để cập nhật track.'); }
});
$('importSrt').addEventListener('change', async event => { const file = event.target.files[0]; if (file) { if (file.size > 2_000_000) return studioNotice('SRT quá lớn.', true); $('subtitleText').value = await file.text(); } event.target.value = ''; });
$('translationReviewFile').addEventListener('change', event => importTranslationReviewFile(event.target.files[0]));
$('reviewFilter').addEventListener('change', () => { if (speakerReview) { syncReviewDraftFromDOM(); renderTimeline(speakerReview); } });
$('saveReviewDraftNow').addEventListener('click', async () => { syncReviewDraftFromDOM(); if (!reviewDraftDirty) { reviewDraftDirty = true; reviewDraftRevision++; } await persistReviewDraft(true); });
$('addMissingCueToggle').addEventListener('click', () => { $('addMissingCueForm').hidden = !$('addMissingCueForm').hidden; if (!$('addMissingCueForm').hidden) $('missingCueStart').focus(); });
$('addMissingCueSubmit').addEventListener('click', addMissingCueFromEvidence);
for (const id of ['missingCueStart','missingCueEnd']) $(id).addEventListener('input', refreshMissingCueAudio);
$('legacyAuditFilter').addEventListener('change', () => { if (speakerReview) renderLegacyAudit(speakerReview); });
$('refreshSpeakerReview').addEventListener('click', () => speakerReview && openSpeakerReview(speakerReview.job.id));
$('saveAsdCalibration').addEventListener('click', async () => {
  if (!speakerReview) return;
  const items = [...$('asdCalibrationTracks').children].flatMap(card => {
    const confirm = card.querySelector('[data-field="confirmVisualMatch"]');
    if (!confirm?.checked) return [];
    return [{ trackId: card.dataset.trackId, speakerId: card.querySelector('[data-field="calibrationSpeaker"]')?.value, sourceCueId: card.querySelector('[data-field="calibrationCueId"]')?.value, confirmVisualMatch: true, acknowledgeConflict: card.querySelector('[data-field="acknowledgeConflict"]')?.checked === true }];
  });
  if (!items.length || items.some(item => !item.speakerId || !item.sourceCueId)) return studioNotice('Chọn speaker, đoạn calibration và xác nhận các track đã xem.', true);
  const result = await studioAction('speakers/calibrate', { authorized: $('aiAuthorized').checked, jobId: speakerReview.job.id, items });
  if (result) await openSpeakerReview(result.job.id);
});
$('studioQueuePause').addEventListener('click', async () => {
  const result = await studioAction('queue/control', { paused: !studioState?.queuePaused });
  if (result) renderStudio(await api('studio/state'));
});
$('saveDubTimeline').addEventListener('click', saveDubTimeline);
$('exportGroundTruth').addEventListener('click', exportGroundTruth);
$('continueAutoDub').addEventListener('click', async () => {
  if (!speakerReview) return;
  const saved = await saveDubTimeline();
  if (!saved) return;
  const result = await studioAction('dub/continue', { authorized: $('aiAuthorized').checked, voiceAuthorized: $('aiVoiceAuthorized').checked, jobId: speakerReview.job.id });
  if (result) { $('speakerReviewPanel').hidden = true; studioNotice('Đã đưa job vào hàng đợi tổng hợp.'); }
});
refreshStudio();
