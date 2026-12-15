import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { existsSync, createReadStream, statSync } from 'node:fs';
import { createStudio } from './studio-service.js';
import { checkTools } from './download.js';
import { randomBytes } from 'node:crypto';
import { createService } from './web-service.js';
const web=resolve(dirname(fileURLToPath(import.meta.url)),'../web');
export function createWebServer({root=resolve(process.env.VIDEO_DOWNLOADER_ROOT||resolve(homedir(),'Downloads/video-downloader')),service=createService(root),studio:providedStudio}={}) {
  let studio=providedStudio;const getStudio=()=>studio??=createStudio(root);
  service.setCompletionHandler?.(job=>getStudio().enqueue({media:relative(root,job.file),kind:'pipeline',authorized:true,source:'zh',target:'vi',mode:'soft'}));
  const token=randomBytes(24).toString('hex');
  const assets={'/':['index.html','text/html; charset=utf-8'],'/style.css':['style.css','text/css; charset=utf-8'],'/app.js':['app.js','text/javascript; charset=utf-8'],'/studio.js':['studio.js','text/javascript; charset=utf-8']};
  const server=createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');res.setHeader('Cross-Origin-Resource-Policy','same-origin');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; media-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const json=(data,status=200)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(data));};
    try {
      const host=`127.0.0.1:${server.address()?.port}`;
      if(req.headers.host!==host && req.headers.host!==`localhost:${server.address()?.port}`)return json({error:'Host không hợp lệ.'},403);
      const requestUrl=new URL(req.url,'http://localhost');const path=requestUrl.pathname;
      if(req.method==='GET'&&path==='/favicon.ico'){res.writeHead(204);return res.end();}
      if(req.method==='GET'&&assets[path]){const [name,type]=assets[path];res.writeHead(200,{'Content-Type':type});return res.end(await readFile(resolve(web,name)));}
      if(req.method==='GET'&&path==='/api/session')return json({token});
      if(req.method==='GET'&&path==='/api/health'){let ffmpeg=false,chromium=false;try{checkTools();ffmpeg=true;}catch{}try{const {chromium:c}=await import('playwright');chromium=existsSync(process.env.VDL_CHROMIUM_PATH||c.executablePath());}catch{}return json({node:process.version,ffmpeg,chromium});}
      if(req.method==='GET'&&path==='/api/state')return json(service.snapshot());
      if(req.method==='GET'&&path==='/api/history')return json(service.list());
      if(req.method==='GET'&&path==='/api/studio/state')return json(getStudio().snapshot());
      if(req.method==='GET'&&path==='/api/studio/health')return json(await getStudio().health());
      if(req.method==='GET'&&path==='/api/studio/speakers')return json(getStudio().getSpeakerReview(requestUrl.searchParams.get('job')));
      if(req.method==='GET'&&path==='/api/studio/asd-preview'){
        const file=getStudio().safeAsdPreview(requestUrl.searchParams.get('job')),size=statSync(file).size;let start=0,end=size-1,status=200;const headers={'Content-Type':'video/mp4','Accept-Ranges':'bytes','Content-Length':size};
        if(req.headers.range){const m=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range);if(!m||(!m[1]&&!m[2])){res.writeHead(416,{'Content-Range':`bytes */${size}`});return res.end();}if(m[1]){start=Number(m[1]);end=m[2]?Math.min(Number(m[2]),size-1):size-1;}else start=Math.max(0,size-Number(m[2]));if(start>end||start>=size||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)){res.writeHead(416,{'Content-Range':`bytes */${size}`});return res.end();}status=206;headers['Content-Range']=`bytes ${start}-${end}/${size}`;headers['Content-Length']=end-start+1;}
        res.writeHead(status,headers);if(!size)return res.end();const stream=createReadStream(file,{start,end});stream.on('error',()=>res.destroy());res.on('close',()=>stream.destroy());return stream.pipe(res);
      }
      if(req.method==='GET'&&path==='/api/studio/voices')return json(getStudio().voiceLibrary(requestUrl.searchParams.get('media')));
      if(req.method==='GET'&&['/api/studio/speaker-sample','/api/studio/voice-sample','/api/studio/voice-preview','/api/studio/speaker-preview','/api/studio/cue-audio'].includes(path)){const file=path.endsWith('/speaker-sample')?getStudio().safeCandidate(requestUrl.searchParams.get('job'),requestUrl.searchParams.get('speaker'),requestUrl.searchParams.get('candidate')):path.endsWith('/voice-sample')?getStudio().safeProfileAudio(requestUrl.searchParams.get('id')):path.endsWith('/voice-preview')?getStudio().safeVoicePreview(requestUrl.searchParams.get('id')):path.endsWith('/speaker-preview')?getStudio().safeSpeakerPreview(requestUrl.searchParams.get('job'),requestUrl.searchParams.get('speaker'),requestUrl.searchParams.get('candidate')):await getStudio().getCueAudio(requestUrl.searchParams.get('job'),requestUrl.searchParams.get('index'),requestUrl.searchParams.get('start'),requestUrl.searchParams.get('end'),requestUrl.searchParams.get('track')||'source');const audio=await readFile(file);res.writeHead(200,{'Content-Type':'audio/wav','Content-Length':audio.length});return res.end(audio);}
      if(req.method==='GET'&&['/api/studio/asset','/api/studio/subtitle'].includes(path)){
        const id=requestUrl.searchParams.get('id'),variant=requestUrl.searchParams.get('variant')||'video';
        if(path.endsWith('/subtitle')){if(!['original','translated'].includes(variant))return json({error:'Loại phụ đề không hợp lệ.'},400);const vtt=requestUrl.searchParams.get('vtt')==='1';const t=await getStudio().subtitle(id,variant,vtt);res.writeHead(200,{'Content-Type':vtt?'text/vtt; charset=utf-8':'text/plain; charset=utf-8'});return res.end(t);}
          if(!['video','soft','burn','dub'].includes(variant))return json({error:'Loại media không hợp lệ.'},400);
        const file=getStudio().getAsset(id,variant),size=statSync(file).size,ext=file.split('.').pop().toLowerCase(),mime=({mp4:'video/mp4',m4v:'video/mp4',webm:'video/webm',mov:'video/quicktime',mkv:'video/x-matroska'})[ext]||'application/octet-stream';
        let start=0,end=size-1,status=200;const headers={'Content-Type':mime,'Accept-Ranges':'bytes'};if(requestUrl.searchParams.get('download')==='1')headers['Content-Disposition']='attachment';
        if(req.headers.range){const m=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range);if(!m||(!m[1]&&!m[2])){res.writeHead(416,{'Content-Range':`bytes */${size}`});return res.end();}if(m[1]){start=Number(m[1]);end=m[2]?Math.min(Number(m[2]),size-1):size-1;}else{start=Math.max(0,size-Number(m[2]));}if(start>end||start>=size||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)){res.writeHead(416,{'Content-Range':`bytes */${size}`});return res.end();}status=206;headers['Content-Range']=`bytes ${start}-${end}/${size}`;}
        headers['Content-Length']=Math.max(0,end-start+1);res.writeHead(status,headers);if(!size)return res.end();const stream=createReadStream(file,{start,end});stream.on('error',()=>res.destroy());res.on('close',()=>stream.destroy());return stream.pipe(res);
      }
      if(req.method!=='POST'||!['/api/analyze','/api/start','/api/stop','/api/pause','/api/cancel','/api/retry','/api/source','/api/studio/enqueue','/api/studio/cancel','/api/studio/retry','/api/studio/queue/control','/api/studio/import','/api/studio/save','/api/studio/speakers/review','/api/studio/speakers/review-bulk','/api/studio/speakers/calibrate','/api/studio/translation-review/import','/api/studio/review-draft/save','/api/studio/timeline/save','/api/studio/dub/continue','/api/studio/voices/rename','/api/studio/voices/revoke','/api/studio/voices/preview','/api/studio/speakers/preview-candidate','/api/studio/speakers/preview-candidates','/api/studio/segment/regenerate'].includes(path))return json({error:'Không tìm thấy.'},404);
      if(req.headers['x-local-token']!==token|| (req.headers.origin&&req.headers.origin!==`http://${req.headers.host}`))return json({error:'Yêu cầu không hợp lệ.'},403);
      if(!String(req.headers['content-type']).startsWith('application/json'))return json({error:'Chỉ nhận JSON.'},415);
      let body='';for await(const chunk of req){body+=chunk;if(body.length>((path==='/api/studio/save'||path==='/api/studio/timeline/save'||path==='/api/studio/review-draft/save'||path==='/api/studio/translation-review/import')?2_100_000:32768))return json({error:'Dữ liệu quá lớn.'},413);}
      const data=JSON.parse(body||'{}');
      if(path==='/api/studio/enqueue')return json(getStudio().enqueue(data),202);
      if(path==='/api/studio/cancel')return json(getStudio().cancel(data.id));
      if(path==='/api/studio/queue/control')return json(getStudio().setQueuePaused(data.paused===true));
      if(path==='/api/studio/retry')return json(getStudio().retry(data),202);
      if(path==='/api/studio/import')return json(await getStudio().importMedia(data));
      if(path==='/api/studio/save')return json(await getStudio().saveSubtitle(data));
      if(path==='/api/studio/speakers/review')return json(await getStudio().reviewSpeaker(data));
      if(path==='/api/studio/speakers/review-bulk')return json(await getStudio().reviewSpeakersBulk(data));
      if(path==='/api/studio/speakers/calibrate')return json(getStudio().calibrateActiveSpeaker(data));
      if(path==='/api/studio/translation-review/import')return json(getStudio().importTranslationReview(data));
      if(path==='/api/studio/review-draft/save')return json(getStudio().saveReviewDraft(data));
      if(path==='/api/studio/timeline/save')return json(await getStudio().saveTimeline(data));
      if(path==='/api/studio/dub/continue')return json(getStudio().continueDub(data),202);
      if(path==='/api/studio/voices/rename')return json(await getStudio().renameProfile(data));
      if(path==='/api/studio/voices/revoke')return json(await getStudio().revokeProfile(data));
      if(path==='/api/studio/voices/preview')return json(await getStudio().makeVoicePreview(data),202);
      if(path==='/api/studio/speakers/preview-candidate')return json(await getStudio().previewSpeakerCandidate(data),202);
      if(path==='/api/studio/speakers/preview-candidates')return json(await getStudio().previewSpeakerCandidates(data),202);
      if(path==='/api/studio/segment/regenerate')return json(getStudio().regenerateSegment(data),202);
      if(path==='/api/analyze')return json(await service.analyze(data));
      if(path==='/api/start')return json(service.start(data),202);
      if(path==='/api/pause')return json(service.pauseQueue());
      if(path==='/api/cancel')return json(service.cancel(data));
      if(path==='/api/source')return json(service.setSource(data));
      if(path==='/api/retry')return json(service.retry(data),202);
      return json(service.stopQueue());
    }catch(e){if(!res.headersSent)json({error:String(e.message).replace(/https?:\/\/[^\s"'<>]+/g,'[URL]').slice(0,500)},400);else res.end();}
  });
  return {server,service,closeStudio:async()=>{if(studio)await studio.close();}};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const port=Number(process.env.PORT||4173);
  if(!Number.isInteger(port)||port<1||port>65535)throw new Error('PORT không hợp lệ.');
  const {server,service,closeStudio}=createWebServer();
  server.listen(port,'127.0.0.1',()=>console.log(`Video Downloader: http://127.0.0.1:${port}\nNhấn Ctrl+C để dừng máy chủ (chờ các lượt tải đang chạy hoàn tất).`));
  let closing=false;const shutdown=async()=>{if(closing)return;closing=true;server.close();await service.close();await closeStudio();};
  process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
}
