import { whisperEngine, voiceEngine } from './ai-platform.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, statSync, lstatSync, existsSync, realpathSync, readFileSync } from 'node:fs';
import { copyFile, readFile, unlink, mkdir } from 'node:fs/promises';
import { resolve, relative, dirname, basename, extname, isAbsolute, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { shortHash,safeName } from './core.js';
import { transcribe, translate, exportVideo, dubVideo, atomicText, probe, pythonPath, dubbingPythonPath, voicePythonPath, speakerPythonPath } from './studio-engine.js';
import { stopVoiceWorker } from './voice-worker.js';
import { EpisodeRenderLane } from './episode-render-lane.js';
import { prepareAutomaticDub, generateAutomaticDub, previewAutomaticVoice, previewAutomaticVoiceCandidates } from './auto-dub.js';
import { confidentProfileMatch, rankProfileMatches, speakerConfidenceThresholds } from './speakers.js';
import { uniqueAutomaticMatches } from './profile-matching.js';
import { inspectAI } from './ai-health.js';
import { parseSrt,toSrt,toVtt } from './subtitles.js';
import { spawn, spawnSync } from 'node:child_process';
import { originalPrediction, evaluationBaseline, editedMapping, isNoSpeech, mergeReviewDraft, reviewDraftIssues, validateReviewDraft, validateTimelineReview } from './review-integrity.js';
import { pendingQuality, qualityReviewUpdate, validateTranslationReviewImport, applyVisualEvidence } from './episode-quality.js';
const videoExt=new Set(['.mp4','.mkv','.mov','.webm','.m4v']),audioExt=new Set(['.wav','.aiff','.aif','.flac','.m4a','.mp3','.aac','.ogg']);const clean=e=>String(e?.message||e).replace(/https?:\/\/[^\s"'<>]+/g,'[URL]').slice(0,1200);
const alignmentThresholds=speakerConfidenceThresholds();
const groundTruthStatuses=new Set(['pending','speaker','overlap','no_speech','unclear','untracked']);
const cueConfidenceStatus=cue=>cue.speakerConfidenceStatus||(cue.overlap?'LOW_CONFIDENCE':(Number(cue.confidence)||0)>=alignmentThresholds.high?'HIGH_CONFIDENCE':(Number(cue.confidence)||0)>=alignmentThresholds.medium?'MEDIUM_CONFIDENCE':'LOW_CONFIDENCE');
export function createStudio(root,deps={}){root=resolve(root);mkdirSync(resolve(root,'.download-state'),{recursive:true});const db=new DatabaseSync(resolve(root,'.download-state/studio.sqlite'));
 db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS studio_jobs(id TEXT PRIMARY KEY, media TEXT NOT NULL, kind TEXT NOT NULL, options TEXT NOT NULL, status TEXT NOT NULL, percent INTEGER NOT NULL DEFAULT 0, detail TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL, batch_id TEXT); CREATE TABLE IF NOT EXISTS studio_controls(key TEXT PRIMARY KEY,value TEXT NOT NULL); INSERT OR IGNORE INTO studio_controls(key,value) VALUES ('queue_paused','0');`);
 const jobColumns=new Set(db.prepare('PRAGMA table_info(studio_jobs)').all().map(c=>c.name));
 if(!jobColumns.has('stage'))db.exec("ALTER TABLE studio_jobs ADD COLUMN stage TEXT NOT NULL DEFAULT 'queued'");
 if(!jobColumns.has('checkpoint'))db.exec("ALTER TABLE studio_jobs ADD COLUMN checkpoint TEXT NOT NULL DEFAULT '{}'");
 if(!jobColumns.has('batch_id'))db.exec('ALTER TABLE studio_jobs ADD COLUMN batch_id TEXT');
 db.exec(`CREATE TABLE IF NOT EXISTS voice_profiles(id TEXT PRIMARY KEY, series_id TEXT NOT NULL, origin_speaker_id TEXT NOT NULL, character_name TEXT NOT NULL DEFAULT '', reference_audio TEXT NOT NULL, reference_text TEXT NOT NULL, embedding_json TEXT NOT NULL, quality INTEGER NOT NULL, consent_status TEXT NOT NULL CHECK(consent_status IN ('approved','revoked')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS voice_profiles_series ON voice_profiles(series_id,consent_status);
 CREATE TABLE IF NOT EXISTS studio_speaker_assignments(media TEXT NOT NULL, speaker_id TEXT NOT NULL, series_id TEXT NOT NULL, profile_id TEXT, score REAL, status TEXT NOT NULL CHECK(status IN ('matched','needs_review','unmapped')), PRIMARY KEY(media,speaker_id));
 CREATE TABLE IF NOT EXISTS studio_engine_checks(engine TEXT PRIMARY KEY, verified_at TEXT NOT NULL, details TEXT NOT NULL);
 PRAGMA user_version=3;
 UPDATE studio_jobs SET status='pending', detail='Khôi phục sau khi đóng ứng dụng; bấm Thử lại.' WHERE status IN ('queued','running');`);
 const rendering=new EpisodeRenderLane();
 let active=null,closing=false,voicePreviewTail=Promise.resolve(),voicePreviewPending=0;const engines={transcribe,translate,exportVideo,dubVideo,prepareAutomaticDub,generateAutomaticDub,previewAutomaticVoice,previewAutomaticVoiceCandidates,...deps};
 const speakerReady=deps.speakerReady||(()=>existsSync(speakerPythonPath())),voiceReady=deps.voiceReady||(()=>existsSync(voicePythonPath()));
 function mediaPath(rel){if(typeof rel!=='string'||!rel||isAbsolute(rel)||rel.split(/[\\/]/).some(p=>p.startsWith('.')))throw Error('Media không hợp lệ.');const file=resolve(root,rel),r=relative(root,file);if(r.startsWith('..'+sep)||r==='..'||isAbsolute(r)||!videoExt.has(extname(file).toLowerCase())||!existsSync(file)||!lstatSync(file).isFile()||realpathSync(file)!==resolve(realpathSync(root),r))throw Error('Không tìm thấy media trong thư viện.');return file;}
 function subtitles(file){return {original:file+'.original.srt',translated:file+'.translated.srt'};}
 function regular(file){return existsSync(file)&&lstatSync(file).isFile()&&!lstatSync(file).isSymbolicLink();}
 function library(){const list=[];function walk(dir,depth){if(depth>5||list.length>=1500)return;for(const e of readdirSync(dir,{withFileTypes:true})){if(e.name.startsWith('.'))continue;const full=resolve(dir,e.name);if(e.isDirectory()){walk(full,depth+1);continue;}if(!e.isFile()||!videoExt.has(extname(e.name).toLowerCase())||/\.part\.mp4$/i.test(e.name)||/\.studio-(?:soft|burn|dub)\.mp4$/i.test(e.name))continue;const s=subtitles(full);list.push({id:relative(root,full),name:e.name,folder:relative(root,dir),size:statSync(full).size,original:regular(s.original),translated:regular(s.translated),soft:regular(full+'.studio-soft.mp4'),burn:regular(full+'.studio-burn.mp4'),dub:regular(full+'.studio-dub.mp4')});if(list.length>=1500)break;}}walk(root,0);return list.sort((a,b)=>a.id.localeCompare(b.id,undefined,{numeric:true}));}
 function getAsset(rel,variant='video'){const f=mediaPath(rel),s=subtitles(f);const file=({video:f,original:s.original,translated:s.translated,soft:f+'.studio-soft.mp4',burn:f+'.studio-burn.mp4',dub:f+'.studio-dub.mp4'})[variant];if(!file||!regular(file))throw Error('File chưa tồn tại.');return file;}
 function queuePaused(){return db.prepare("SELECT value FROM studio_controls WHERE key='queue_paused'").get()?.value==='1';}
 function batchSummaries(){const groups=new Map();for(const row of db.prepare('SELECT batch_id,media,status,percent,detail FROM studio_jobs WHERE batch_id IS NOT NULL ORDER BY created').all()){if(!groups.has(row.batch_id))groups.set(row.batch_id,{id:row.batch_id,total:0,queued:0,running:0,needsReview:0,done:0,failed:0,canceled:0,pending:0,failures:[]});const batch=groups.get(row.batch_id);batch.total++;const key=row.status==='needs_review'?'needsReview':row.status;if(Object.hasOwn(batch,key))batch[key]++;if(row.status==='failed')batch.failures.push({media:row.media,reason:row.detail});}return [...groups.values()].slice(-20).reverse();}
 function snapshot(){return {platform:process.platform,root,library:library(),jobs:db.prepare('SELECT id,media,kind,status,percent,detail,stage,created,updated,batch_id AS batchId FROM studio_jobs ORDER BY created DESC LIMIT 200').all(),batches:batchSummaries(),queuePaused:queuePaused(),active:active?.id||[...rendering.values()][0]?.id||null,rendering:[...rendering.values()].map(task=>task.id)};}
 function saveCheckpoint(id,stage,value){db.prepare('UPDATE studio_jobs SET stage=?,checkpoint=?,updated=? WHERE id=?').run(stage,JSON.stringify(value),new Date().toISOString(),id);}
 function seriesId(rel){const file=mediaPath(rel),folder=relative(root,dirname(file));return shortHash(folder==='Imported'?relative(root,file):(folder||relative(root,file)));}
 function markVerified(engine,details=''){db.prepare('INSERT INTO studio_engine_checks VALUES (?,?,?) ON CONFLICT(engine) DO UPDATE SET verified_at=excluded.verified_at,details=excluded.details').run(engine,new Date().toISOString(),String(details).slice(0,300));}
 function update(id,status,percent,detail){db.prepare('UPDATE studio_jobs SET status=?,percent=?,detail=?,updated=? WHERE id=?').run(status,percent,clean(detail),new Date().toISOString(),id);}
 function updateStage(id,stage,percent,detail){db.prepare('UPDATE studio_jobs SET status=?,stage=?,percent=?,detail=?,updated=? WHERE id=?').run('running',stage,Math.min(99,Math.max(0,Math.round(percent))),clean(detail),new Date().toISOString(),id);}
 async function withVoicePreview(task){if(active||rendering.size)throw Error('Một tác vụ AI khác đang chạy; hãy chờ tác vụ đó xong rồi thử preview.');voicePreviewPending++;let release;const previous=voicePreviewTail;voicePreviewTail=new Promise(resolvePromise=>{release=resolvePromise;});try{await previous;if(active||rendering.size)throw Error('Một tác vụ AI khác đang chạy; hãy thử preview sau.');return await task();}finally{voicePreviewPending--;release();if(!active&&!closing)void pump();}}
 function options(b){const model=String(b.model||'qwen3:8b'),whisperModel=String(b.whisperModel||'mlx-community/whisper-small-mlx'),source=String(b.source||'zh'),target=String(b.target||'vi'),batchSize=Number(b.batchSize||12),mode=b.mode==='burn'?'burn':'soft',tts=String(b.tts||'voxcpm2'),ttsMode=String(b.ttsMode||'fast'),voiceSample=String(b.voiceSample||''),voiceText=String(b.voiceText||'').trim();if(!/^[\w.:-]+$/.test(model)||!/^mlx-community\/[\w.-]+$/.test(whisperModel)||!['zh','en','ja','ko','vi','auto'].includes(source)||!['vi','en','zh','ja','ko'].includes(target)||!Number.isInteger(batchSize)||batchSize<1||batchSize>30||!['voxcpm2','linh'].includes(tts)||!['fast','quality','adaptive'].includes(ttsMode)||voiceSample.length>2048||voiceText.length>5000)throw Error('Cấu hình AI không hợp lệ.');if(model.endsWith('-cloud')||model.endsWith(':cloud'))throw Error('Chỉ chọn model Ollama chạy local.');return {model,whisperModel,source,target,batchSize,mode,tts,ttsMode,voiceSample,voiceText};}
 function enqueue(b){
  if(closing)throw Error('Ứng dụng đang đóng.');
  if(b.authorized!==true)throw Error('Xác nhận quyền xử lý nội dung.');
  if(!['transcribe','translate','export','pipeline','dub','dub-auto'].includes(b.kind))throw Error('Tác vụ không hợp lệ.');
  const f=mediaPath(b.media),o=options(b),s=subtitles(f),auto=b.kind==='dub-auto';
  if(b.kind==='translate'&&!regular(s.original))throw Error('Chưa có phụ đề gốc.');
  if(b.kind==='export'&&!regular(s.translated)&&!regular(s.original))throw Error('Chưa có phụ đề.');
  if(b.kind==='dub'&&!regular(s.translated))throw Error('Cần có phụ đề tiếng Việt đã dịch trước khi lồng tiếng.');
  if((b.kind==='dub'||auto)&&o.target!=='vi')throw Error('Hãy chọn “Dịch sang Tiếng Việt” trước khi lồng tiếng.');
  if(auto){if(!speakerReady())throw Error('Thiếu Pyannote/SpeechBrain. Chạy npm run setup:speakers.');if(o.tts==='voxcpm2'&&!voiceReady())throw Error('VoxCPM2 chưa cài. Chạy npm run setup:voxcpm.');if(o.tts==='linh'&&!existsSync('/usr/bin/say'))throw Error('Không tìm thấy giọng tổng hợp macOS.');if(regular(f+'.studio-dub.mp4'))throw Error('Video lồng tiếng đã tồn tại; không ghi đè.');}
  if(b.kind==='dub'&&o.tts==='voxcpm2'){if(b.voiceAuthorized!==true)throw Error('Xác nhận bạn có quyền sử dụng mẫu giọng này.');if(!isAbsolute(o.voiceSample)||!existsSync(o.voiceSample)||lstatSync(o.voiceSample).isSymbolicLink()||!lstatSync(o.voiceSample).isFile()||lstatSync(o.voiceSample).size>100_000_000||!audioExt.has(extname(o.voiceSample).toLowerCase()))throw Error('Nhập đường dẫn tuyệt đối đến file mẫu giọng WAV/AIFF/FLAC/MP3/M4A hợp lệ (tối đa 100 MB).');if(!o.voiceText)throw Error('Nhập nguyên văn lời thoại trong file mẫu giọng.');if(!existsSync(voicePythonPath()))throw Error('VoxCPM2 chưa cài. Chạy npm run setup:voxcpm.');o.voiceSample=realpathSync(o.voiceSample);}
  if(b.kind==='dub'&&o.tts==='linh'&&!existsSync('/usr/bin/say'))throw Error('Không tìm thấy giọng đọc macOS.');
  if(db.prepare("SELECT id FROM studio_jobs WHERE media=? AND status IN ('queued','running','needs_review')").get(b.media))throw Error('Video đã có tác vụ đang chờ, chạy hoặc cần duyệt.');
  const batchId=b.batchId==null?null:String(b.batchId);if(batchId&&!/^[\da-f-]{36}$/i.test(batchId))throw Error('Batch ID không hợp lệ.');
  const id=randomUUID(),now=new Date().toISOString();
  db.prepare('INSERT INTO studio_jobs(id,media,kind,options,status,percent,detail,created,updated,stage,checkpoint,batch_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(id,b.media,b.kind,JSON.stringify(o),'queued',0,'Đang chờ',now,now,'queued','{}',batchId);
  void pump();return {id};
 }
 async function pump(){
  if(active||closing||queuePaused())return;
  if(voicePreviewPending){voicePreviewTail.then(()=>void pump());return;}
  const j=db.prepare("SELECT * FROM studio_jobs WHERE status='queued' ORDER BY created, rowid LIMIT 1").get();
  if(!j)return;
  // Claim before the first await. Engines may hand off without reporting progress.
  const claim=db.prepare("UPDATE studio_jobs SET status='running',updated=? WHERE id=? AND status='queued'").run(new Date().toISOString(),j.id);
  if(!claim.changes)return;
  const controller=new AbortController(),task={id:j.id,controller,promise:null};active=task;
  task.promise=Promise.resolve().then(async()=>{
   try{
    const file=mediaPath(j.media),s=subtitles(file),opts=JSON.parse(j.options),signal=controller.signal;
    signal.throwIfAborted();
    if(j.kind!=='dub-auto'||j.stage!=='generating'||opts.tts==='linh')stopVoiceWorker();
    if(j.kind==='dub-auto'){
     const output=file+'.studio-dub.mp4',series=seriesId(j.media),workDir=resolve(root,'.download-state','dubbing','jobs',j.id);
     const progress=(p,d)=>{const text=String(d||'');const stage=/Demucs/i.test(text)?'separating':/Pyannote|speaker/i.test(text)?'diarizing':/Whisper|nhận diện lời thoại/i.test(text)?'transcribing':/Ollama|dịch/i.test(text)?'translating':/VoxCPM/i.test(text)?'generating':/ghép/i.test(text)?'muxing':/âm thanh/i.test(text)?'extracting':j.stage==='generating'?'generating':'preparing';updateStage(j.id,j.stage==='generating'?'generating':stage,p,d);};
     if(j.stage==='generating'){
      const cp=JSON.parse(j.checkpoint||'{}'),replaceOutput=cp.replaceOutput===true,assignments={};if(regular(output)&&!replaceOutput)throw Error('File lồng tiếng đã tồn tại; không ghi đè.');
      for(const speakerId of new Set(cp.cues.map(c=>c.speakerId).filter(Boolean))){
       const row=db.prepare("SELECT p.id,p.reference_audio,p.reference_text FROM studio_speaker_assignments a JOIN voice_profiles p ON p.id=a.profile_id WHERE a.media=? AND a.speaker_id=? AND a.series_id=? AND a.status='matched' AND p.consent_status='approved'").get(j.media,speakerId,series);
       if(row)assignments[speakerId]={id:row.id,referenceAudio:safeProfileAudio(row.id),referenceText:row.reference_text};
      }
      await engines.generateAutomaticDub(file,output,cp,assignments,opts,{signal,progress,cacheDir:resolve(root,'.download-state','dubbing','cache'),replace:replaceOutput,onRenderReady:()=>{
       if(process.env.STUDIO_PARALLEL_EPISODES==='1'&&active===task&&rendering.tryHandoff(task)){
        active=null;
        if(!closing)void pump();
        return true;
       }
       return false;
      }});
      cp.replaceOutput=false;saveCheckpoint(j.id,'done',cp);
      if(opts.tts==='linh')markVerified('macos-say','Explicit local synthetic voice selected; this is not voice cloning.');else{
       const models=(cp.benchmark?.voice?.model_metrics||[]).filter(row=>row.generation_calls>0).map(row=>row.model);
       if(models.some(model=>model.startsWith('VoxCPM2-GGUF-Q8_0/')))markVerified('voxcpm2-gguf','VoxCPM2 GGUF generated mapped segments with reference audio and transcript.');
       if(models.some(model=>model.endsWith('VoxCPM2-4bit')))markVerified('voxcpm2','VoxCPM2 4-bit generated mapped speaker segments with reference audio and transcript.');
       if(models.some(model=>model.endsWith('VoxCPM2-8bit')))markVerified('voxcpm2-8bit','VoxCPM2 8-bit generated mapped speaker segments with reference audio and transcript.');
      }markVerified('demucs','Demucs separated vocals/background.');markVerified('ffmpeg','FFmpeg mixed and muxed the dubbed video.');
      update(j.id,'done',100,opts.tts==='linh'?'Đã tạo video bằng giọng tổng hợp local; đây không phải giọng clone.':'Đã lồng tiếng clone theo từng speaker.');
     }else{
      const profiles=db.prepare("SELECT id,character_name AS label,character_name,quality,embedding_json AS embedding FROM voice_profiles WHERE series_id=? AND consent_status='approved'").all(series);
      const cp=await engines.prepareAutomaticDub(file,s.original,s.translated,opts,{signal,progress,workDir,profiles});
      cp.seriesId=series;cp.media=j.media;saveCheckpoint(j.id,'needs_review',cp);
      for(const engine of cp.verifiedEngines||[])markVerified(engine,`Automatic dubbing inference succeeded: ${engine}.`);
      if((cp.speakers||[]).length===0)throw Error('Không nhận diện được người nói; hãy kiểm tra âm thanh và thử lại.');
      const uniqueMatches=uniqueAutomaticMatches(cp.speakers||[],confidentProfileMatch);
      for(const speaker of cp.speakers||[]){const match=uniqueMatches.get(speaker.speaker_id),centroid=speaker.seriesMatchSuggestions?.[0],suggestion=match||centroid;db.prepare("INSERT INTO studio_speaker_assignments(media,speaker_id,series_id,profile_id,score,status) VALUES (?,?,?,?,?,'needs_review') ON CONFLICT(media,speaker_id) DO UPDATE SET series_id=excluded.series_id,profile_id=excluded.profile_id,score=excluded.score,status='needs_review'").run(j.media,speaker.speaker_id,series,suggestion?.profileId||null,suggestion?.score??null);}
      update(j.id,'needs_review',100,'Phân tích xong; duyệt mẫu giọng và ghép từng speaker với voice profile trước khi tạo video.');
     }
    }else{
     const stages=j.kind==='pipeline'?['transcribe','translate','export']:[j.kind];
     for(let i=0;i<stages.length;i++){
      signal.throwIfAborted();const stage=stages[i],progress=(p,d)=>update(j.id,'running',Math.min(99,Math.round((i+Math.max(0,Math.min(100,p)/100))/stages.length*100)),d);
      progress(0,stage);const output=stage==='transcribe'?s.original:stage==='translate'?s.translated:stage==='dub'?file+'.studio-dub.mp4':file+`.studio-${opts.mode}.mp4`;
      if(regular(output)){if(j.kind==='pipeline'){progress(100,'Bỏ qua file đã tồn tại');continue;}throw Error('File đầu ra đã tồn tại; không ghi đè.');}
      if(stage==='transcribe'){await engines.transcribe(file,output,opts,{signal,progress});markVerified(whisperEngine,opts.whisperModel);}
      else if(stage==='translate'){await engines.translate(s.original,output,opts,{signal,progress});markVerified('ollama',opts.model);}
      else if(stage==='dub'){await engines.dubVideo(file,s.translated,output,opts,{signal,progress});markVerified('demucs','Demucs split vocals/background.');markVerified(opts.tts==='linh'?'macos-say':voiceEngine,'Voice generation succeeded.');}
      else{await engines.exportVideo(file,regular(s.translated)?s.translated:s.original,output,opts,{signal,progress});markVerified('ffmpeg','Video export succeeded.');}
     }
     update(j.id,'done',100,'Hoàn tất');
    }
   }catch(e){
    let cp={};try{cp=checkpointFor(j);}catch{}
    if(j.kind==='dub-auto'&&j.stage==='generating'&&!controller.signal.aborted&&cp.replaceOutput!==true&&Array.isArray(cp.cues)&&cp.cues.length){
     saveCheckpoint(j.id,'needs_review',cp);update(j.id,'needs_review',100,`Xuất video thất bại; có thể sửa timeline hoặc thử lại từ cache: ${e.message}`);
    }else update(j.id,controller.signal.aborted?'canceled':'failed',0,controller.signal.aborted?'Đã hủy':e.message);
   }
   finally{if(active===task)active=null;rendering.finish(task);if(!closing)void pump();}
  });
  await task.promise;
 }
 function cancel(id){const j=db.prepare('SELECT * FROM studio_jobs WHERE id=?').get(id);if(!j||!['queued','running','pending','needs_review'].includes(j.status))throw Error('Không thể hủy tác vụ.');const task=active?.id===id?active:rendering.get(id);if(task)task.controller.abort();else update(id,'canceled',0,'Đã hủy');return {ok:true};}
 function setQueuePaused(paused){db.prepare("UPDATE studio_controls SET value=? WHERE key='queue_paused'").run(paused===true?'1':'0');if(paused!==true)void pump();return {queuePaused:queuePaused()};}
 function retry(b){if(b.authorized!==true)throw Error('Xác nhận quyền xử lý.');const j=db.prepare('SELECT * FROM studio_jobs WHERE id=?').get(b.id);if(!j||!['failed','pending','canceled'].includes(j.status))throw Error('Không thể thử lại.');if(db.prepare("SELECT id FROM studio_jobs WHERE media=? AND status IN ('queued','running','needs_review')").get(j.media))throw Error('Video đang có tác vụ.');if(j.kind==='dub-auto'&&j.stage==='needs_review'){update(j.id,'needs_review',100,'Phân tích đã checkpoint; tiếp tục duyệt speaker.');return {ok:true};}const retryOptions=JSON.parse(j.options||'{}');if(j.kind==='dub-auto'&&j.stage==='generating'&&retryOptions.tts!=='linh'&&b.voiceAuthorized!==true)throw Error('Xác nhận lại quyền nhân bản trước khi tiếp tục lồng tiếng.');update(j.id,'queued',0,'Đang chờ');void pump();return {ok:true};}
 function checkpointFor(job){try{return JSON.parse(job?.checkpoint||'{}');}catch{throw Error('Checkpoint lồng tiếng bị hỏng; không thể tiếp tục an toàn.');}}
 function voiceLibrary(media){const series=seriesId(media);return db.prepare("SELECT id,series_id,origin_speaker_id,character_name,reference_text,quality,consent_status,created_at,updated_at FROM voice_profiles WHERE series_id=? AND consent_status='approved' ORDER BY created_at").all(series);}
 function nearbyFile(job,suffix){const media=mediaPath(job.media),file=suffix.startsWith('/')?resolve(dirname(media),suffix.slice(1)):resolve(`${media}${suffix}`),rel=relative(root,file);return rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel)||!regular(file)?null:file;}
 function localJson(file){if(!file)return null;try{if(statSync(file).size>64_000_000)return null;return JSON.parse(readFileSync(file,'utf8'));}catch{return null;}}
 function sourceIds(cues){return cues.map((cue,index)=>({...cue,sourceCueId:String(cue.sourceCueId||`source-${index+1}`)}));}
 function originalCueIndex(cp,rawCues){if(Array.isArray(cp.sourceCueIndex))return sourceIds(cp.sourceCueIndex);const roots=new Map();for(const [index,cue]of rawCues.entries()){const id=String(cue.sourceCueId||`source-${index+1}`),baseline=cue.evaluationBaseline||cue;if(!roots.has(id))roots.set(id,{cueId:baseline.cueId||cue.cueId||`cue-${index}`,sourceCueId:id,start:Number(baseline.start??cue.start),end:Number(baseline.end??cue.end),sourceText:String(baseline.sourceText??cue.sourceText??'')});}return [...roots.values()];}
 function nearbyTranslationReview(job,cues,duration){
  const srt=nearbyFile(job,'.translated.review-v2.srt'),metaFile=nearbyFile(job,'.translated.review-v2.srt.json');if(!srt||!metaFile)return null;
  const meta=localJson(metaFile);if(meta?.jobId!==job.id)return {source:'nearby-review-v2',status:'job_mismatch',reason:'Sidecar không thuộc job hiện tại.'};
  try{const parsed=parseSrt(readFileSync(srt,'utf8'));if(parsed.length!==cues.length)return {source:'nearby-review-v2',status:'split_or_count_mismatch',expected:cues.length,received:parsed.length,reason:'Số cue khác nhau; cần import JSON có sourceCueId và segments rõ ràng.'};const groups=validateTranslationReviewImport(cues,parsed.map((cue,index)=>({sourceCueId:cues[index].sourceCueId,segments:[cue]})),duration);return {source:'nearby-review-v2',status:'available',changedCount:Number(meta.changedCount)||0,remainingDenseReviewCount:Number(meta.remainingDenseReviewCount)||0,groups,importedAt:meta.generatedAt||null};}catch(error){return {source:'nearby-review-v2',status:'invalid',reason:clean(error)};}
 }
 function asrReviewByCue(job,cues){
  const report=localJson(nearbyFile(job,'/episode-v2-targeted-asr-review.json'));if(report?.jobId!==job.id||!Array.isArray(report.windows))return new Map();
  const rows=new Map();for(const cue of cues)rows.set(cue.sourceCueId,{source:[],vocals:[],agreements:[]});
  for(const window of report.windows){for(const overlap of window.currentCueOverlaps||[]){const row=rows.get(overlap.sourceCueId);if(!row)continue;for(const track of ['source','vocals']){const value=window.tracks?.[track];if(value?.transcript)row[track].push({start:window.window?.start,end:window.window?.end,transcript:value.transcript,words:value.words||[]});}if(window.sourceVocalsAgreement)row.agreements.push(window.sourceVocalsAgreement);}}
  return rows;
 }
 function activeSpeakerReview(job,cues,cp){
  const comparison=localJson(nearbyFile(job,'/episode-v2-asd-speaker-comparison.json'));if(comparison?.jobId!==job.id||!Array.isArray(comparison.diarizationTrackCandidates))return {available:false,tracks:[],calibrations:cp.activeSpeakerCalibrations||{}};
  const uncertain=new Set(cues.filter(c=>!c.speakerId||c.speakerConfidenceStatus!=='HIGH_CONFIDENCE'||c.hybridEvidence?.conflict).map(c=>c.sourceCueId)),tracks=new Map();
  for(const row of comparison.diarizationTrackCandidates){if(!uncertain.has(row.sourceCueId))continue;for(const candidate of row.anonymousTracks||[]){if(!tracks.has(candidate.trackId))tracks.set(candidate.trackId,{trackId:candidate.trackId,cues:[]});tracks.get(candidate.trackId).cues.push({sourceCueId:row.sourceCueId,start:row.start,end:row.end,coverage:candidate.coverage,diarizationSpeaker:row.diarizationSpeaker||null,confidence:row.confidence||null,sourceText:row.sourceText||'',translation:row.text||''});}}
  return {available:true,interval:comparison.interval||null,model:comparison.model||null,previewAvailable:!!nearbyFile(job,'/episode-v2-talknet-preview.mp4'),tracks:[...tracks.values()].map(track=>({...track,cues:track.cues.sort((a,b)=>a.start-b.start)})),calibrations:cp.activeSpeakerCalibrations||{}};
 }
 function getSpeakerReview(id){
  const job=db.prepare('SELECT * FROM studio_jobs WHERE id=?').get(id);if(!job||job.kind!=='dub-auto')throw Error('Không tìm thấy tác vụ lồng tiếng tự động.');
  const cp=checkpointFor(job),series=cp.seriesId||seriesId(job.media),jobOptions=JSON.parse(job.options||'{}');
  const assignments=db.prepare('SELECT speaker_id,profile_id,score,status FROM studio_speaker_assignments WHERE media=? AND series_id=?').all(job.media,series),profiles=voiceLibrary(job.media);
  const speakers=(cp.speakers||[]).map(s=>{const sampleUrl=candidate=>`/api/studio/speaker-sample?job=${encodeURIComponent(job.id)}&speaker=${encodeURIComponent(s.speaker_id)}&candidate=${encodeURIComponent(candidate.candidate_id||'')}`;const clean=candidate=>candidate?{...candidate,candidateId:candidate.candidate_id,path:undefined,sampleUrl:sampleUrl(candidate)}:null;return {speakerId:s.speaker_id,turnCount:s.turn_count,reference:clean(s.reference),candidates:(s.candidates||[]).map(clean),matches:s.matches||[],seriesMatchSuggestions:s.seriesMatchSuggestions||[],assignment:assignments.find(a=>a.speaker_id===s.speaker_id)||null};});
  for(const speaker of speakers)speaker.model=cp.speakerModels?.[speaker.speakerId]||'auto';
  const rawCues=sourceIds(cp.cues||[]),importSources=originalCueIndex(cp,rawCues),nearby=nearbyTranslationReview(job,importSources,Number(cp.duration)||0),imported=cp.translationReviewImport?.groups||nearby?.groups||[],proposalById=new Map(imported.map(group=>[group.sourceCueId,group])),asr=asrReviewByCue(job,rawCues);
  const audit=localJson(nearbyFile(job,'/episode-quality-v2-review-draft-audit.json')),auditUsable=audit?.job?.id===job.id?audit:null,legacyByNewId=new Map();
  for(const row of auditUsable?.versionComparison?.rows||[])for(const newId of row.newIds||[]){if(!legacyByNewId.has(newId))legacyByNewId.set(newId,[]);legacyByNewId.get(newId).push({oldId:row.oldId,start:row.start,end:row.end,text:row.text,coverage:row.coverage,status:row.status,textContained:row.textContained});}
  let cues=rawCues.map((cue,index)=>({...cue,cueId:cue.cueId||`cue-${index}`,originalIndex:index,...originalPrediction(cue,cueConfidenceStatus),evaluationBaseline:cue.createdFromMissingCue?null:evaluationBaseline(cue,index,cueConfidenceStatus),groundTruthReviewed:cue.groundTruthReviewed===true,groundTruthStatus:cue.groundTruthStatus||'pending',groundTruthSpeakerId:cue.groundTruthSpeakerId||null,speakerConfidenceStatus:cueConfidenceStatus(cue),suggestedSpeakerId:cue.suggestedSpeakerId||cue.speakerId||null,asrEvidence:cue.asrEvidence||asr.get(cue.sourceCueId)||{source:[],vocals:[],agreements:[]},legacyEvidence:legacyByNewId.get(index+1)||[],translationProposal:cue.translationProposal||proposalById.get(cue.sourceCueId)||null}));
  const draftIssues=Array.isArray(cp.reviewDraft?.cues)?reviewDraftIssues(rawCues,cp.reviewDraft.cues,Number(cp.duration)||0,(cp.speakers||[]).map(s=>s.speaker_id)):[];
  if(Array.isArray(cp.reviewDraft?.cues))cues=mergeReviewDraft(cues,cp.reviewDraft.cues);
  const pending=cues.filter(c=>!isNoSpeech(c));
  const auditRows=auditUsable?.versionComparison?.rows||[],sourceFlags=auditUsable?.sourceFlags||[];
  const auditSummary=auditUsable?{sourceCount:auditUsable.versionComparison?.oldCount,translatedCount:auditUsable.versionComparison?.newCount,lowCoverage:auditUsable.versionComparison?.lowCoverage,changedLegacyContent:auditRows.filter(row=>row.status==='changed_text_review').length,repeatedAsr:sourceFlags.filter(row=>(row.issues||[]).includes('repeated_asr_run')).length,timingProposals:rawCues.filter(cue=>cue.timingReview).length,changedTranslationDraft:auditUsable.draftComparison?.changed,denseTranslationDraft:auditUsable.draftComparison?.dense}:null;
  return {job:{id:job.id,media:job.media,status:job.status,stage:job.stage,percent:job.percent,detail:job.detail,tts:jobOptions.tts||'voxcpm2',ttsMode:jobOptions.ttsMode||'fast'},seriesId:series,speakers,turns:cp.turns||[],exclusiveTurns:cp.exclusiveTurns||[],cues,sourceCueIndex:importSources.map(cue=>({sourceCueId:cue.sourceCueId,start:cue.start,end:cue.end,sourceText:cue.sourceText||''})),timelineUpdatedAt:cp.timelineUpdatedAt||null,profiles,alignmentReport:cp.alignmentReport||null,benchmark:cp.benchmark||null,auditSummary,auditRows,sourceFlags,reviewDraft:cp.reviewDraft?{updatedAt:cp.reviewDraft.updatedAt,validationIssues:draftIssues,speakerModels:cp.reviewDraft.speakerModels||{}}:null,translationReview:cp.translationReviewImport?{source:'checkpoint',status:'imported',importedAt:cp.translationReviewImport.importedAt,changedCount:cp.translationReviewImport.changedCount}:nearby,activeSpeakerReview:activeSpeakerReview(job,cues,cp),preflight:{total:cues.length,pendingQuality:pendingQuality(cues).length,unmapped:pending.filter(c=>!c.speakerId).length,lowConfidence:pending.filter(c=>!['HIGH_CONFIDENCE','MANUALLY_CONFIRMED'].includes(c.speakerConfidenceStatus)&&c.speakerConfirmed!==true).length,translationCandidates:cues.filter(c=>c.translationProposal).length}};
 }
 function safeCandidate(jobId,speakerId,candidateId){const job=db.prepare('SELECT * FROM studio_jobs WHERE id=?').get(jobId);if(!job||job.kind!=='dub-auto')throw Error('Không tìm thấy mẫu speaker.');const cp=checkpointFor(job),speaker=(cp.speakers||[]).find(s=>s.speaker_id===speakerId),candidate=candidateId?(speaker?.candidates||[]).find(c=>c.candidate_id===candidateId):speaker?.reference;if(!candidate?.path)throw Error('Speaker chưa có mẫu giọng đủ rõ; không thể clone tự động.');const base=resolve(root,'.download-state','dubbing','jobs',jobId),path=resolve(candidate.path),rel=relative(base,path);if(rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel)||!regular(path)||realpathSync(path)!==resolve(realpathSync(base),rel)||statSync(path).size>20_000_000)throw Error('Mẫu giọng không nằm trong vùng phân tích an toàn.');return path;}
 async function getCueAudio(jobId,index,startValue,endValue,track='source'){
  const job=db.prepare('SELECT * FROM studio_jobs WHERE id=?').get(jobId);if(!job||job.kind!=='dub-auto')throw Error('Không tìm thấy tác vụ lồng tiếng.');
  const cp=checkpointFor(job),cue=Number.isInteger(Number(index))?cp.cues?.[Number(index)]:null;if(!cue&&(!Number.isFinite(Number(startValue))||!Number.isFinite(Number(endValue))))throw Error('Không tìm thấy câu thoại trong timeline.');
  if(!['source','vocals'].includes(track))throw Error('Loại audio preview không hợp lệ.');
  const base=resolve(root,'.download-state','dubbing','jobs',jobId),audioPath=track==='vocals'?cp.vocalsAudio:cp.sourceAudio;
  if(!audioPath)throw Error(track==='vocals'?'Không có audio Demucs vocals trong checkpoint.':'Không có audio nguồn trong checkpoint.');
  const source=resolve(audioPath),rel=relative(base,source);
  if(rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel)||!regular(source)||realpathSync(source)!==resolve(realpathSync(base),rel))throw Error('Không tìm thấy audio gốc an toàn cho câu thoại.');
  const cueStart=Number(startValue??cue?.start),cueEnd=Number(endValue??cue?.end),start=Math.max(0,cueStart-0.35),end=Math.min(Number(cp.duration)||cueEnd,cueEnd+0.35);if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start||end-start>120)throw Error('Khoảng audio câu thoại không hợp lệ.');
  const folder=resolve(root,'.download-state','dubbing','cache','cue-audio');await mkdir(folder,{recursive:true});const output=resolve(folder,`${shortHash(`${jobId}:${track}:${start}:${end}`)}.wav`);
  if(!regular(output))await new Promise((resolvePromise,reject)=>{const child=spawn('ffmpeg',['-nostdin','-v','error','-y','-ss',String(start),'-i',source,'-t',String(end-start),'-ac','1','-ar','16000','-c:a','pcm_s16le',output],{stdio:'ignore'});child.once('error',reject);child.once('close',code=>code===0?resolvePromise():reject(Error('Không thể cắt audio câu thoại.')));});
  return output;
 }
 function safeProfileAudio(id){const p=db.prepare("SELECT reference_audio FROM voice_profiles WHERE id=? AND consent_status='approved'").get(id);if(!p)throw Error('Không tìm thấy voice profile đã được duyệt.');const base=resolve(root,'.download-state','voice-library'),path=resolve(root,p.reference_audio),rel=relative(base,path);if(rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel)||!regular(path)||realpathSync(path)!==resolve(realpathSync(root),p.reference_audio))throw Error('File mẫu giọng không hợp lệ.');return path;}
 async function reviewSpeaker(b){
  if(b.authorized!==true)throw Error('Cần xác nhận quyền xử lý nội dung.');
  const job=db.prepare('SELECT * FROM studio_jobs WHERE id=?').get(b.jobId);if(!job||job.kind!=='dub-auto'||job.status!=='needs_review')throw Error('Tác vụ không ở bước duyệt speaker.');
  const cp=checkpointFor(job),series=cp.seriesId||seriesId(job.media),speaker=(cp.speakers||[]).find(s=>s.speaker_id===b.speakerId);if(!speaker)throw Error('Speaker không thuộc video này.');if(b.action!=='unmap'&&b.voiceAuthorized!==true)throw Error('Xác nhận quyền hoặc sự đồng ý cho giọng đã chọn.');
  const now=new Date().toISOString();let profileId=null,score=null;
  if(b.action==='approve'){
   const selected=(speaker.candidates||[]).find(c=>c.candidate_id===b.candidateId)||speaker.reference,embedding=selected?.embedding||speaker.embedding;
   if(!selected?.transcript||!Array.isArray(embedding)||!embedding.length)throw Error('Thiếu transcript hoặc ECAPA embedding cho mẫu giọng này.');
   if((selected.score<50||selected.issues?.length)&&b.acceptQuality!==true)throw Error('Mẫu giọng có cảnh báo chất lượng; nghe thử và xác nhận rõ trước khi dùng.');
   const candidate=safeCandidate(job.id,speaker.speaker_id,selected.candidate_id),name=String(b.characterName||'').trim().slice(0,100),id=randomUUID(),folder=resolve(root,'.download-state','voice-library'),dest=resolve(folder,`${id}.wav`);await mkdir(folder,{recursive:true});
   try{await copyFile(candidate,dest,1);db.prepare('INSERT INTO voice_profiles VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(id,series,speaker.speaker_id,name,relative(root,dest),selected.transcript,JSON.stringify(embedding),Number(selected.score)||0,'approved',now,now);}catch(error){await unlink(dest).catch(()=>{});throw error;}speaker.reference=selected;speaker.embedding=embedding;saveCheckpoint(job.id,'needs_review',cp);profileId=id;
  }else if(b.action==='match'){
   const profile=db.prepare("SELECT id FROM voice_profiles WHERE id=? AND series_id=? AND consent_status='approved'").get(String(b.profileId||''),series);if(!profile)throw Error('Chỉ ghép với voice profile đã được duyệt trong cùng series.');profileId=profile.id;score=(speaker.matches||[]).find(m=>m.profileId===profileId)?.score??null;
  }else if(b.action==='unmap'){
   db.prepare("INSERT INTO studio_speaker_assignments VALUES (?,?,?,NULL,NULL,'unmapped') ON CONFLICT(media,speaker_id) DO UPDATE SET profile_id=NULL,score=NULL,status='unmapped'").run(job.media,speaker.speaker_id,series);return getSpeakerReview(job.id);
  }else throw Error('Thao tác speaker không hợp lệ.');
  db.prepare("INSERT INTO studio_speaker_assignments VALUES (?,?,?,?,?,'matched') ON CONFLICT(media,speaker_id) DO UPDATE SET profile_id=excluded.profile_id,score=excluded.score,status='matched'").run(job.media,speaker.speaker_id,series,profileId,score);
  return getSpeakerReview(job.id);
 }
 async function reviewSpeakersBulk(b){
  if(b.authorized!==true||b.voiceAuthorized!==true)throw Error('Cần xác nhận quyền xử lý và sự đồng ý phù hợp cho từng giọng đã chọn.');
  const job=db.prepare('SELECT * FROM studio_jobs WHERE id=?').get(b.jobId);if(!job||job.kind!=='dub-auto'||job.status!=='needs_review')throw Error('Tác vụ không ở bước duyệt speaker.');
  if(!Array.isArray(b.items)||!b.items.length||b.items.length>40)throw Error('Chọn từ 1 đến 40 mẫu giọng để duyệt cùng lúc.');
  const cp=checkpointFor(job),series=cp.seriesId||seriesId(job.media),now=new Date().toISOString(),folder=resolve(root,'.download-state','voice-library');await mkdir(folder,{recursive:true});
  const prepared=b.items.map(item=>{const speaker=(cp.speakers||[]).find(s=>s.speaker_id===item.speakerId);const candidate=(speaker?.candidates||[]).find(c=>c.candidate_id===item.candidateId)||speaker?.reference;const embedding=candidate?.embedding||speaker?.embedding;if(!speaker||!candidate?.transcript||!Array.isArray(embedding)||!embedding.length)throw Error(`Mẫu của ${item.speakerId||'speaker'} thiếu transcript hoặc embedding.`);if((candidate.score<50||candidate.issues?.length)&&item.acceptQuality!==true)throw Error(`Mẫu của ${item.speakerId} có cảnh báo chất lượng; xác nhận riêng hoặc bỏ khỏi nhóm.`);return {item,speaker,candidate,embedding,path:safeCandidate(job.id,speaker.speaker_id,candidate.candidate_id),id:randomUUID(),name:String(item.characterName||'').trim().slice(0,100)};});
  if(new Set(prepared.map(entry=>entry.speaker.speaker_id)).size!==prepared.length)throw Error('Mỗi speaker chỉ được duyệt một mẫu trong cùng thao tác.');
  const destinations=[];
  try{
   for(const entry of prepared){const dest=resolve(folder,`${entry.id}.wav`);await copyFile(entry.path,dest,1);destinations.push(dest);entry.dest=dest;}
   db.exec('BEGIN IMMEDIATE');
   try{for(const entry of prepared){db.prepare('INSERT INTO voice_profiles VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(entry.id,series,entry.speaker.speaker_id,entry.name,relative(root,entry.dest),entry.candidate.transcript,JSON.stringify(entry.embedding),Number(entry.candidate.score)||0,'approved',now,now);db.prepare("INSERT INTO studio_speaker_assignments VALUES (?,?,?,?,?,'matched') ON CONFLICT(media,speaker_id) DO UPDATE SET profile_id=excluded.profile_id,score=excluded.score,status='matched'").run(job.media,entry.speaker.speaker_id,series,entry.id,null);}db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}
   for(const entry of prepared){entry.speaker.reference=entry.candidate;entry.speaker.embedding=entry.embedding;}saveCheckpoint(job.id,'needs_review',cp);
  }catch(error){for(const path of destinations)await unlink(path).catch(()=>{});throw error;}
  return getSpeakerReview(job.id);
 }
 async function saveTimeline(b){
  if(b.authorized!==true)throw Error('Xác nhận quyền xử lý nội dung.');const job=db.prepare('SELECT * FROM studio_jobs WHERE id=?').get(b.jobId);if(!job||job.kind!=='dub-auto'||job.status!=='needs_review')throw Error('Timeline chỉ có thể sửa trong bước duyệt.');if(!Array.isArray(b.cues)||!b.cues.length||b.cues.length>20000)throw Error('Timeline trống hoặc quá dài.');
  const cp=checkpointFor(job),knownSpeakers=[...(cp.speakers||[])].map(s=>s.speaker_id),speakerIds=new Set(knownSpeakers),previousCues=sourceIds(cp.cues||[]),normalized=validateTimelineReview(previousCues,b.cues,Number(cp.duration)||0,knownSpeakers),now=new Date().toISOString();
  if(!Array.isArray(cp.sourceCueIndex))cp.sourceCueIndex=previousCues.map((cue,index)=>({cueId:cue.cueId||`cue-${index}`,sourceCueId:cue.sourceCueId,start:cue.start,end:cue.end,sourceText:cue.sourceText||''}));
  const cues=normalized.map((c,i)=>{
   const isNew=c.isDraftNew===true,originalIndex=isNew?null:Number(c.originalIndex),previous=isNew?c:previousCues[originalIndex];
   const start=Number(c.start),end=Number(c.end),text=String(c.text||'').trim(),speakerId=c.speakerId?String(c.speakerId):null;
   const groundTruthStatus=String(c.groundTruthStatus||'pending'),groundTruthReviewed=c.groundTruthReviewed===true,groundTruthSpeakerId=c.groundTruthSpeakerId?String(c.groundTruthSpeakerId):null;
   if(!previous||!Number.isFinite(start)||!Number.isFinite(end)||start<0||end<=start||end>cp.duration||!text||text.length>4000||(speakerId&&!speakerIds.has(speakerId))||!groundTruthStatuses.has(groundTruthStatus))throw Error(`Dòng ${i+1} trong timeline không hợp lệ.`);
   if((groundTruthReviewed&&groundTruthStatus==='pending')||(!groundTruthReviewed&&groundTruthStatus!=='pending')||(groundTruthStatus==='speaker'&&(!groundTruthSpeakerId||!speakerIds.has(groundTruthSpeakerId)))||(groundTruthStatus!=='speaker'&&groundTruthSpeakerId))throw Error(`Nhãn ground truth dòng ${i+1} chưa hợp lệ.`);
   const sourceText=String(c.sourceText??previous.sourceText??'');if(sourceText.length>4000)throw Error('Source text too long');
   const sourceCueId=String(c.sourceCueId||previous.sourceCueId||''),translationProposal=c.translationProposal||previous.translationProposal||null;if(translationProposal&&translationProposal.sourceCueId!==sourceCueId)throw Error(`Bản dịch đề xuất không khớp sourceCueId tại dòng ${i+1}.`);
   const qualityIssues=new Set([...(previous.qualityIssues||[]),...(c.qualityIssues||[])]);if(isNew)qualityIssues.add('added_cue_review');if(sourceText!==String(previous.sourceText||''))qualityIssues.add('source_transcript_edit_review');
   if(c.translationProposalApplied===true){if(!translationProposal)throw Error(`Thiếu bản dịch đề xuất tại dòng ${i+1}.`);qualityIssues.add(translationProposal.split?'translation_split_review':'translation_import_review');}
   const qualityBase={...previous,qualityIssues:[...qualityIssues]},quality=qualityReviewUpdate(qualityBase,{...c,start,end,text,speakerId,sourceText});
   const prediction=isNew?{modelSuggestedSpeakerId:null,modelConfidenceStatus:'LOW_CONFIDENCE'}:originalPrediction(previous,cueConfidenceStatus),baseline=isNew||previous.createdFromMissingCue?null:evaluationBaseline(previous,originalIndex,cueConfidenceStatus),mapping=editedMapping(previous,{start,end,speakerId,speakerConfirmed:c.speakerConfirmed},cueConfidenceStatus);
   const sameGroundTruth=previous.groundTruthReviewed===groundTruthReviewed&&previous.groundTruthStatus===groundTruthStatus&&previous.groundTruthSpeakerId===groundTruthSpeakerId;
   return {...previous,...c,cueId:String(c.cueId),sourceCueId,originalIndex,start,end,text,speakerId,...mapping,...prediction,...quality,qualityIssues:[...qualityIssues],translationProposal,evaluationBaseline:baseline,sourceText,createdFromMissingCue:isNew||previous.createdFromMissingCue===true,isDraftNew:false,groundTruthReviewed,groundTruthStatus,groundTruthSpeakerId,groundTruthReviewedAt:groundTruthReviewed?(sameGroundTruth?previous.groundTruthReviewedAt||now:now):null};
  }).map((cue,index)=>({...cue,originalIndex:index}));
  if(b.speakerModels!==undefined){if(!b.speakerModels||typeof b.speakerModels!=='object'||Array.isArray(b.speakerModels))throw Error('Speaker model settings are invalid.');const models={};for(const [speakerId,model] of Object.entries(b.speakerModels)){if(!speakerIds.has(speakerId)||!['auto','4bit','8bit'].includes(model))throw Error('Speaker model settings are invalid.');if(model!=='auto')models[speakerId]=model;}cp.speakerModels=models;}
  let aligned=null;if(cp.workDir){const jobsDir=resolve(root,'.download-state','dubbing','jobs'),jobDir=resolve(jobsDir,job.id),rel=relative(realpathSync(jobsDir),realpathSync(jobDir));if(resolve(cp.workDir)!==jobDir||rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel))throw Error('Checkpoint work directory is invalid.');aligned=resolve(jobDir,'aligned-translated.srt');}
  cp.cues=cues;cp.timelineUpdatedAt=now;delete cp.reviewDraft;saveCheckpoint(job.id,'needs_review',cp);const speechCues=cues.filter(c=>!isNoSpeech(c)),assigned=speechCues.filter(c=>c.speakerId&&(['HIGH_CONFIDENCE','MANUALLY_CONFIRMED'].includes(c.speakerConfidenceStatus)||c.speakerConfirmed)).length,unresolved=speechCues.length-assigned;update(job.id,'needs_review',100,unresolved?`${assigned}/${speechCues.length} câu đã xác nhận speaker; còn ${unresolved} câu cần duyệt.`:`Đã xác nhận speaker cho ${speechCues.length} câu; sẵn sàng tiếp tục lồng tiếng.`);if(aligned)await atomicText(aligned,toSrt(cues),{replace:true});return getSpeakerReview(job.id);
 }
 function saveReviewDraft(b){
  const job=db.prepare('SELECT * FROM studio_jobs WHERE id=?').get(b.jobId);if(!job||job.kind!=='dub-auto'||job.status!=='needs_review')throw Error('Bản nháp chỉ lưu trong bước review.');
  const cp=checkpointFor(job),previous=sourceIds(cp.cues||[]),known=(cp.speakers||[]).map(s=>s.speaker_id),cues=validateReviewDraft(previous,b.cues,Number(cp.duration)||0,known),speakerModels={};
  if(b.speakerModels!==undefined){if(!b.speakerModels||typeof b.speakerModels!=='object'||Array.isArray(b.speakerModels))throw Error('Speaker model settings are invalid.');for(const [speakerId,model] of Object.entries(b.speakerModels)){if(!known.includes(speakerId)||!['auto','4bit','8bit'].includes(model))throw Error('Speaker model settings are invalid.');if(model!=='auto')speakerModels[speakerId]=model;}}
  cp.reviewDraft={schema:'ai-video-studio/review-draft/v1',updatedAt:new Date().toISOString(),cues,speakerModels};saveCheckpoint(job.id,'needs_review',cp);return getSpeakerReview(job.id);
 }
 function importTranslationReview(b){
  if(b.authorized!==true)throw Error('Xác nhận quyền xử lý nội dung.');const job=db.prepare('SELECT * FROM studio_jobs WHERE id=?').get(b.jobId);if(!job||job.kind!=='dub-auto'||job.status!=='needs_review')throw Error('Chỉ có thể import bản dịch khi job đang chờ review.');
  const cp=checkpointFor(job),cues=sourceIds(cp.cues||[]),sources=originalCueIndex(cp,cues),groups=validateTranslationReviewImport(sources,b.cues,Number(cp.duration)||0),byId=new Map(groups.map(group=>[group.sourceCueId,group]));
  cp.cues=cues.map(cue=>({...cue,translationProposal:byId.get(cue.sourceCueId)||cue.translationProposal||null}));cp.translationReviewImport={schema:'ai-video-studio/translation-review/v2',source:'user-import',fileName:String(b.fileName||'review-v2').slice(0,160),importedAt:new Date().toISOString(),changedCount:groups.filter(group=>group.split||group.segments[0]?.text!==cueTextForId(sources,group.sourceCueId)||!group.timestampMatches).length,groups};
  saveCheckpoint(job.id,'needs_review',cp);return getSpeakerReview(job.id);
 }
 function cueTextForId(cues,id){return cues.find(cue=>cue.sourceCueId===id)?.text||'';}
 function calibrateActiveSpeaker(b){
  if(b.authorized!==true)throw Error('Xác nhận quyền xử lý nội dung.');const job=db.prepare('SELECT * FROM studio_jobs WHERE id=?').get(b.jobId);if(!job||job.kind!=='dub-auto'||job.status!=='needs_review')throw Error('Chỉ có thể calibrate khi job đang chờ review.');
  const cp=checkpointFor(job),review=getSpeakerReview(job.id),items=Array.isArray(b.items)?b.items:[b];if(!items.length||items.length>50)throw Error('Chọn từ 1 đến 50 calibration để lưu cùng lúc.');const known=new Set(review.speakers.map(s=>s.speakerId)),now=new Date().toISOString();cp.activeSpeakerCalibrations=cp.activeSpeakerCalibrations||{};
  for(const item of items){const speakerId=String(item.speakerId||''),trackId=String(item.trackId||''),sourceCueId=String(item.sourceCueId||'');if(!known.has(speakerId))throw Error('Speaker ID calibration không hợp lệ.');
   const candidate=review.activeSpeakerReview.tracks.find(track=>track.trackId===trackId)?.cues.find(cue=>cue.sourceCueId===sourceCueId);if(!candidate||Number(candidate.coverage)<0.6)throw Error(`Track ${trackId} không đủ độ phủ hình ảnh tại ${sourceCueId}.`);
   if(item.confirmVisualMatch!==true)throw Error(`Cần xác nhận preview hình ảnh cho ${trackId}.`);if(candidate.diarizationSpeaker&&candidate.diarizationSpeaker!==speakerId&&item.acknowledgeConflict!==true)throw Error(`ASD và audio mâu thuẫn tại ${sourceCueId}; xác nhận riêng sau khi nghe lại.`);
   cp.activeSpeakerCalibrations[trackId]={trackId,speakerId,calibrationCueId:sourceCueId,confirmed:true,confirmedAt:now,model:review.activeSpeakerReview.model||null,coverage:candidate.coverage,diarizationSpeaker:candidate.diarizationSpeaker||null,conflict:Boolean(candidate.diarizationSpeaker&&candidate.diarizationSpeaker!==speakerId)};
  }
  const raw=localJson(nearbyFile(job,'.asd.json')),comparison=localJson(nearbyFile(job,'/episode-v2-asd-speaker-comparison.json'));
  if(raw?.schema===1&&comparison?.jobId===job.id&&raw.mediaSha256===comparison.mediaSha256&&Array.isArray(raw.windows)){
   const trackMappings=Object.entries(cp.activeSpeakerCalibrations).map(([id,item])=>({trackId:id,speakerId:item.speakerId,confirmed:item.confirmed===true}));
   cp.cues=applyVisualEvidence(sourceIds(cp.cues||[]),{...raw,trackMappings},review.speakers.map(s=>s.speakerId));
  }
  saveCheckpoint(job.id,'needs_review',cp);return getSpeakerReview(job.id);
 }
 function continueDub(b){
  if(b.authorized!==true||b.voiceAuthorized!==true)throw Error('Cần xác nhận quyền xử lý và nhân bản các giọng đã chọn.');const job=db.prepare('SELECT * FROM studio_jobs WHERE id=?').get(b.jobId);if(!job||job.kind!=='dub-auto'||job.status!=='needs_review')throw Error('Tác vụ không chờ duyệt.');
  const jobOptions=JSON.parse(job.options||'{}'),clone=jobOptions.tts==='voxcpm2';
  if(clone&&b.voiceAuthorized!==true)throw Error('Cần xác nhận quyền nhân bản các mẫu đã chọn.');
  if(!clone&&jobOptions.tts!=='linh')throw Error('Chọn rõ VoxCPM2 clone hoặc giọng tổng hợp local trước khi tiếp tục.');
  const cp=checkpointFor(job);if(cp.reviewDraft)throw Error('Còn bản nháp chưa được lưu vào timeline chính thức. Bấm “Lưu review tập” trước khi xuất.');const quality=pendingQuality(cp.cues||[]);if(quality.length)throw Error(`Còn ${quality.length} câu cần duyệt ASR/dịch/timing riêng.`);const series=cp.seriesId||seriesId(job.media),speechCues=(cp.cues||[]).filter(c=>!(c.groundTruthReviewed===true&&c.groundTruthStatus==='no_speech')),pending=speechCues.filter(c=>!c.speakerId||(!['HIGH_CONFIDENCE','MANUALLY_CONFIRMED'].includes(cueConfidenceStatus(c))&&c.speakerConfirmed!==true));if(pending.length)throw Error(`Còn ${pending.length} câu cần xác nhận speaker trong timeline trước khi tiếp tục lồng tiếng.`);const speakerIds=[...new Set(speechCues.map(c=>c.speakerId).filter(Boolean))];if(speechCues.length&&!speakerIds.length)throw Error('Còn câu thoại chưa xác định speaker; chỉnh timeline trước khi tiếp tục.');
  if(clone)for(const id of speakerIds){const row=db.prepare("SELECT 1 FROM studio_speaker_assignments a JOIN voice_profiles p ON p.id=a.profile_id WHERE a.media=? AND a.speaker_id=? AND a.series_id=? AND a.status='matched' AND p.consent_status='approved'").get(job.media,id,series);if(!row)throw Error(`Speaker ${id} chưa được ghép với voice profile đã duyệt.`);}
  db.prepare("UPDATE studio_jobs SET status='queued',stage='generating',percent=0,detail='Đang chờ tổng hợp giọng từng speaker.',updated=? WHERE id=?").run(new Date().toISOString(),job.id);void pump();return {id:job.id};
 }
 async function renameProfile(b){if(b.authorized!==true)throw Error('Xác nhận quyền xử lý.');const name=String(b.characterName||'').trim().slice(0,100);db.prepare("UPDATE voice_profiles SET character_name=?,updated_at=? WHERE id=? AND series_id=? AND consent_status='approved'").run(name,new Date().toISOString(),String(b.profileId||''),seriesId(b.media));return voiceLibrary(b.media);}
 async function revokeProfile(b){
  if(b.authorized!==true)throw Error('Xác nhận quyền xử lý.');
  const row=db.prepare("SELECT * FROM voice_profiles WHERE id=? AND series_id=? AND consent_status='approved'").get(String(b.profileId||''),seriesId(b.media));if(!row)throw Error('Không tìm thấy voice profile.');
  if(!active&&!voicePreviewPending)stopVoiceWorker();
  const affectedMedia=db.prepare('SELECT DISTINCT media FROM studio_speaker_assignments WHERE profile_id=?').all(row.id).map(item=>item.media),now=new Date().toISOString();
  db.prepare("UPDATE voice_profiles SET consent_status='revoked',updated_at=? WHERE id=?").run(now,row.id);
  db.prepare("UPDATE studio_speaker_assignments SET profile_id=NULL,status='needs_review',score=NULL WHERE profile_id=?").run(row.id);
  for(const media of affectedMedia)db.prepare("UPDATE studio_jobs SET status='canceled',percent=0,detail='Đã hủy vì voice profile bị thu hồi.',updated=? WHERE media=? AND kind='dub-auto' AND status IN ('queued','pending','needs_review')").run(now,media);
  const affectedTasks=[active,...rendering.values()].filter(task=>{
   if(!task)return false;
   const job=db.prepare('SELECT media,kind FROM studio_jobs WHERE id=?').get(task.id);
   return job?.kind==='dub-auto'&&affectedMedia.includes(job.media);
  });
  for(const task of affectedTasks)task.controller.abort();
  await Promise.allSettled(affectedTasks.map(task=>task.promise));
  const path=resolve(root,row.reference_audio);await unlink(path).catch(()=>{});
  const cache=resolve(root,'.download-state','dubbing','cache');if(existsSync(cache))for(const name of readdirSync(cache))if(name.startsWith(row.id+'-'))await unlink(resolve(cache,name)).catch(()=>{});
  await unlink(resolve(root,'.download-state','voice-library','previews',`${row.id}.wav`)).catch(()=>{});return {ok:true};
 }
 async function makeVoicePreview(b){
  if(b.authorized!==true||b.voiceAuthorized!==true)throw Error('Cần xác nhận quyền xử lý và quyền nhân bản mẫu giọng.');
  if(!voiceReady())throw Error('VoxCPM2 chưa cài. Chạy npm run setup:voxcpm.');
  const media=String(b.media||''),id=String(b.profileId||''),series=seriesId(media),profile=db.prepare("SELECT id,reference_audio,reference_text FROM voice_profiles WHERE id=? AND series_id=? AND consent_status='approved'").get(id,series);
  if(!profile)throw Error('Chỉ có thể nghe thử profile đã duyệt trong cùng series.');
  const text=String(b.text||'Xin chào. Đây là giọng thử tiếng Việt.').trim();if(!text||text.length>200)throw Error('Câu nghe thử phải từ 1 đến 200 ký tự.');
  const folder=resolve(root,'.download-state','voice-library','previews');await mkdir(folder,{recursive:true});const output=resolve(folder,`${id}.wav`);
  const result=await withVoicePreview(()=>engines.previewAutomaticVoice({id:profile.id,referenceAudio:safeProfileAudio(profile.id),referenceText:profile.reference_text},text,output,{cacheDir:resolve(root,'.download-state','dubbing','cache')}));
  if(result?.metrics?.generation_calls>0)markVerified(voiceEngine,'VoxCPM2 generated preview with reference audio and reference transcript; ECAPA diagnostic completed.');
  return {url:`/api/studio/voice-preview?id=${encodeURIComponent(id)}`,metrics:result?.metrics||null,verification:result?.verification||null};
 }
 async function previewSpeakerCandidate(b){
  if(b.authorized!==true||b.voiceAuthorized!==true)throw Error('Cần xác nhận quyền xử lý và quyền nhân bản mẫu giọng.');if(!voiceReady())throw Error('VoxCPM2 chưa cài. Chạy npm run setup:voxcpm.');
  const job=db.prepare('SELECT * FROM studio_jobs WHERE id=?').get(String(b.jobId||''));if(!job||job.kind!=='dub-auto'||job.status!=='needs_review')throw Error('Tác vụ không ở bước duyệt speaker.');
  const cp=checkpointFor(job),speaker=(cp.speakers||[]).find(item=>item.speaker_id===String(b.speakerId||'')),candidate=(speaker?.candidates||[]).find(item=>item.candidate_id===String(b.candidateId||''));if(!candidate)throw Error('Không tìm thấy mẫu giọng được chọn.');
  if(!candidate.transcript||!Array.isArray(candidate.embedding)||!candidate.embedding.length)throw Error('Mẫu này chưa có transcript hoặc embedding ECAPA.');if((candidate.issues||[]).length&&b.acceptQuality!==true)throw Error('Mẫu có cảnh báo chất lượng; nghe mẫu gốc và xác nhận rõ trước khi tạo clone thử.');
  const referenceAudio=safeCandidate(job.id,speaker.speaker_id,candidate.candidate_id),key=shortHash(`${job.id}:${speaker.speaker_id}:${candidate.candidate_id}`),folder=resolve(root,'.download-state','dubbing','jobs',job.id,'candidate-previews');await mkdir(folder,{recursive:true});const output=resolve(folder,`${key}.wav`);
  const result=await withVoicePreview(()=>engines.previewAutomaticVoice({id:key,referenceAudio,referenceText:candidate.transcript},String(b.text||'Xin chào. Đây là câu thử giọng tiếng Việt.'),output,{cacheDir:resolve(root,'.download-state','dubbing','cache')}));
  return {url:`/api/studio/speaker-preview?job=${encodeURIComponent(job.id)}&speaker=${encodeURIComponent(speaker.speaker_id)}&candidate=${encodeURIComponent(candidate.candidate_id)}`,metrics:result?.metrics||null,verification:result?.verification||null};
 }
 async function previewSpeakerCandidates(b){
  if(b.authorized!==true||b.voiceAuthorized!==true)throw Error('Cần xác nhận quyền xử lý và quyền nhân bản mẫu giọng.');if(!voiceReady())throw Error('VoxCPM2 chưa cài. Chạy npm run setup:voxcpm.');
  const job=db.prepare('SELECT * FROM studio_jobs WHERE id=?').get(String(b.jobId||''));if(!job||job.kind!=='dub-auto'||job.status!=='needs_review')throw Error('Tác vụ không ở bước duyệt speaker.');
  const cp=checkpointFor(job),speaker=(cp.speakers||[]).find(item=>item.speaker_id===String(b.speakerId||''));if(!speaker)throw Error('Không tìm thấy speaker cần thử giọng.');
  const candidates=(speaker.candidates||[]).filter(candidate=>candidate.transcript&&Array.isArray(candidate.embedding)&&candidate.embedding.length&&(!candidate.issues?.length||b.acceptQuality===true)).sort((a,z)=>(Number(z.score)||0)-(Number(a.score)||0)).slice(0,3);
  if(!candidates.length)throw Error('Không có mẫu sạch đủ điều kiện. Hãy nghe mẫu gốc và xác nhận rõ cảnh báo chất lượng nếu muốn thử mẫu đó.');
  const text=String(b.text||'Xin chào. Đây là câu thử giọng tiếng Việt.').trim();if(!text||text.length>200)throw Error('Câu nghe thử phải từ 1 đến 200 ký tự.');
  const folder=resolve(root,'.download-state','dubbing','jobs',job.id,'candidate-previews');await mkdir(folder,{recursive:true});
  const inputs=candidates.map(candidate=>({id:shortHash(`${job.id}:${speaker.speaker_id}:${candidate.candidate_id}`),candidateId:candidate.candidate_id,quality:candidate.score,referenceAudio:safeCandidate(job.id,speaker.speaker_id,candidate.candidate_id),referenceText:candidate.transcript,output:resolve(folder,`${shortHash(`${job.id}:${speaker.speaker_id}:${candidate.candidate_id}`)}.wav`)}));
  const result=await withVoicePreview(()=>engines.previewAutomaticVoiceCandidates(inputs,text,{cacheDir:resolve(root,'.download-state','dubbing','cache')}));
  return {...result,results:(result.results||[]).map(({output,...item})=>({...item,url:`/api/studio/speaker-preview?job=${encodeURIComponent(job.id)}&speaker=${encodeURIComponent(speaker.speaker_id)}&candidate=${encodeURIComponent(item.candidateId)}`}))};
 }
 function safeSpeakerPreview(jobId,speakerId,candidateId){
  const job=db.prepare('SELECT * FROM studio_jobs WHERE id=?').get(String(jobId||''));if(!job||job.kind!=='dub-auto')throw Error('Không tìm thấy preview speaker.');safeCandidate(job.id,String(speakerId||''),String(candidateId||''));const key=shortHash(`${job.id}:${speakerId}:${candidateId}`),base=resolve(root,'.download-state','dubbing','jobs',job.id,'candidate-previews'),path=resolve(base,`${key}.wav`),rel=relative(base,path);if(rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel)||!regular(path)||realpathSync(path)!==resolve(realpathSync(base),`${key}.wav`))throw Error('Chưa có preview clone cho mẫu này.');return path;
 }
 function safeAsdPreview(jobId){const job=db.prepare('SELECT * FROM studio_jobs WHERE id=?').get(String(jobId||''));if(!job||job.kind!=='dub-auto')throw Error('Không tìm thấy tác vụ lồng tiếng.');const file=mediaPath(job.media),candidate=resolve(dirname(file),'episode-v2-talknet-preview.mp4'),rel=relative(root,candidate);if(rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel)||!regular(candidate)||realpathSync(candidate)!==resolve(realpathSync(root),rel))throw Error('Chưa có preview TalkNet cho vùng này.');return candidate;}
 function safeVoicePreview(id){if(!/^[0-9a-f-]{36}$/i.test(String(id||'')))throw Error('Voice profile ID không hợp lệ.');const p=db.prepare("SELECT reference_audio FROM voice_profiles WHERE id=? AND consent_status='approved'").get(String(id||''));if(!p)throw Error('Voice profile không còn được duyệt.');const base=resolve(root,'.download-state','voice-library','previews'),path=resolve(base,`${id}.wav`),rel=relative(base,path);if(rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel)||!regular(path)||realpathSync(path)!==resolve(realpathSync(base),`${id}.wav`))throw Error('Chưa có file nghe thử giọng.');return path;}
 function regenerateSegment(b){
  if(b.authorized!==true||b.voiceAuthorized!==true)throw Error('Cần xác nhận quyền xử lý và nhân bản giọng.');
  const job=db.prepare('SELECT * FROM studio_jobs WHERE id=?').get(b.jobId);if(!job||job.kind!=='dub-auto'||job.status!=='done')throw Error('Chỉ có thể tạo lại câu trong video lồng tiếng đã hoàn tất.');
  if(db.prepare("SELECT id FROM studio_jobs WHERE media=? AND status IN ('queued','running','needs_review') AND id<>?").get(job.media,job.id))throw Error('Video đang có tác vụ khác.');
  const cp=checkpointFor(job),index=Number(b.index),cue=cp.cues?.[index],speakerId=String(b.speakerId||''),text=String(b.text||'').trim(),start=Number(b.start),end=Number(b.end),known=(cp.speakers||[]).some(s=>s.speaker_id===speakerId);
  if(!Number.isInteger(index)||!cue||!known||!Number.isFinite(start)||!Number.isFinite(end)||start<0||end<=start||end>cp.duration||!text||text.length>4000)throw Error('Câu thoại mới không hợp lệ.');
  const series=cp.seriesId||seriesId(job.media),profile=db.prepare("SELECT 1 FROM studio_speaker_assignments a JOIN voice_profiles p ON p.id=a.profile_id WHERE a.media=? AND a.speaker_id=? AND a.series_id=? AND a.status='matched' AND p.consent_status='approved'").get(job.media,speakerId,series);if(!profile)throw Error('Speaker chưa được ghép với voice profile còn hiệu lực.');
  cp.cues[index]={...cue,...originalPrediction(cue,cueConfidenceStatus),evaluationBaseline:evaluationBaseline(cue,index,cueConfidenceStatus),start,end,speakerId,text,speakerConfirmed:true,speakerConfidenceStatus:'MANUALLY_CONFIRMED'};cp.replaceOutput=true;saveCheckpoint(job.id,'generating',cp);
  db.prepare("UPDATE studio_jobs SET status='queued',stage='generating',percent=0,detail=?,updated=? WHERE id=?").run(`Đang tạo lại câu ${index+1} rồi ghép lại video.`,new Date().toISOString(),job.id);void pump();return {id:job.id};
 }
 async function importMedia(b){if(b.authorized!==true||typeof b.path!=='string'||!isAbsolute(b.path))throw Error('Nhập đường dẫn tuyệt đối và xác nhận quyền.');const src=realpathSync(b.path);if(!statSync(src).isFile()||!videoExt.has(extname(src).toLowerCase()))throw Error('Chỉ nhập file video local.');const meta=await probe(src);if(!meta.video||meta.duration<=0)throw Error('File video không hợp lệ.');const folder=resolve(root,'Imported');mkdirSync(folder,{recursive:true});if(realpathSync(folder)!==resolve(realpathSync(root),'Imported'))throw Error('Thư mục import không hợp lệ.');const dst=resolve(folder,`${safeName(basename(src,extname(src)))}-${shortHash(src)}${extname(src).toLowerCase()}`);if(!existsSync(dst)){try{await copyFile(src,dst,1);}catch(e){if(e.code!=='EEXIST'){await unlink(dst).catch(()=>{});throw e;}}}return {id:relative(root,dst)};}
 async function saveSubtitle(b){if(b.authorized!==true)throw Error('Xác nhận quyền xử lý.');const f=mediaPath(b.media);if(!['original','translated'].includes(b.variant))throw Error('Loại phụ đề không hợp lệ.');if(db.prepare("SELECT id FROM studio_jobs WHERE media=? AND status IN ('queued','running','needs_review')").get(b.media))throw Error('Không chỉnh phụ đề khi tác vụ đang chạy hoặc cần duyệt.');const dst=subtitles(f)[b.variant];await atomicText(dst,toSrt(parseSrt(b.text)),{replace:b.replace===true});return {ok:true};}
 async function health(){return inspectAI({pythonPath:pythonPath(),dubbingPythonPath:dubbingPythonPath(),speakerPythonPath:speakerPythonPath(),voicePythonPath:voicePythonPath(),verifications:db.prepare('SELECT engine,verified_at,details FROM studio_engine_checks').all()});}
 return {snapshot,getAsset,enqueue,cancel,setQueuePaused,retry,importMedia,saveSubtitle,health,getSpeakerReview,reviewSpeaker,reviewSpeakersBulk,saveTimeline,saveReviewDraft,importTranslationReview,calibrateActiveSpeaker,safeAsdPreview,continueDub,voiceLibrary,safeCandidate,safeProfileAudio,safeVoicePreview,safeSpeakerPreview,getCueAudio,makeVoicePreview,previewSpeakerCandidate,previewSpeakerCandidates,regenerateSegment,renameProfile,revokeProfile,async subtitle(rel,variant,vtt=false){const t=await readFile(getAsset(rel,variant),'utf8');return vtt?toVtt(parseSrt(t)):t;},async close(){closing=true;const tasks=[active,...rendering.values()].filter(Boolean);for(const task of tasks)task.controller.abort();await Promise.allSettled(tasks.map(task=>task.promise));stopVoiceWorker();db.close();}};
}
