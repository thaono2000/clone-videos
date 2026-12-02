import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { History, httpUrl, mediaType, outputPath, shortHash, sleep, Restricted, Transient } from './core.js';
import { adapterFor,adapterById } from './adapters/registry.js';
import { checkTools, download } from './download.js';

const clean = e => String(e?.message ?? e).replace(/https?:\/\/[^\s"'<>]+/g,'[URL]').slice(0,500);
const publicUrl = url => {const u=new URL(url); return u.origin+u.pathname;};
const integer=(value,min,max,fallback)=>{const n=value===undefined?fallback:Number(value);if(!Number.isInteger(n)||n<min||n>max)throw new Error(`Giá trị phải là số nguyên từ ${min} đến ${max}.`);return n;};
export function optionsFrom(body) {
  if(body.authorized!==true)throw new Error('Cần xác nhận quyền tải và lưu nội dung.');
  const o={headless:body.headless!==false,chrome:body.chrome===true,single:body.single===true,wait:integer(body.wait,1,120,20),concurrency:integer(body.concurrency,1,4,2),retries:integer(body.retries,0,3,2),timeout:integer(body.timeout,10,7200,900)};
  for(const k of ['episode-selector','open-list','play-selector','video-selector'])if(typeof body[k]==='string'&&body[k].trim())o[k]=body[k].trim().slice(0,500);
  return o;
}
export function createService(root, deps={}) {
  const history=new History(resolve(root,'.download-state','history.sqlite'));
  const getBrowser=deps.browser||(()=>import('./browser.js'));
  const downloader=deps.download||download;
  const tools=deps.checkTools||checkTools;
  let onComplete=deps.onComplete;
  let plan=null, jobs=[], phase='idle', message='', stop=false, run=null, paused=false;const canceled=new Set();let runOptions=null;const seenMedia=new Map();const explicitSources=new Map();
  const saved=history.loadWorkspace();if(saved?.plan){plan=saved.plan;jobs=saved.jobs||[];for(const j of jobs)if(['queued','running','retry','analyzing','validating','downloading','paused'].includes(j.status))j.status='pending';phase=saved.phase==='blocked'?'blocked':'stopped';message='Đã khôi phục hàng đợi. Xác nhận quyền tải trước khi tiếp tục.';runOptions=saved.runOptions;}
  function persist(){const canSave=plan&&!plan.direct&&plan.episodes.every(e=>{const u=new URL(e.url);return !u.search&&!u.hash;});history.saveWorkspace(canSave?{phase,plan,jobs:jobs.map(j=>({...j,progress:'',detail:clean(j.detail||'')})),runOptions}:null);}
  const busy=()=>['analyzing','running','stopping'].includes(phase);
  const snapshot=()=>({phase,message,paused,root,plan:plan&&{title:plan.title,fallback:plan.fallback,total:plan.total,incomplete:plan.incomplete,adapter:plan.adapter,episodes:plan.episodes.map(e=>({number:e.number,page:publicUrl(e.url)}))},jobs:jobs.map(({url,id,action,...j})=>j)});
  async function analyze(body) {
    if(busy())throw new Error('Đang xử lý một tác vụ khác.');
    const o=optionsFrom(body),url=httpUrl(body.url),direct=Boolean(mediaType(url));
    plan=null;jobs=[];explicitSources.clear();persist();phase='analyzing';message='Đang nhận diện danh sách tập…';
    let browser;
    try {
      let info;const adapter=adapterFor(url);
      if(direct)info=await adapter.discover(null,null,url,o);
      else {const api=await getBrowser();const opened=await api.openBrowser(o.headless,o.chrome);browser=opened.browser;info=await adapter.discover(api,opened.context,url,o);}
      if(!info.episodes.length)throw new Error('Không tìm thấy tập nào.');
      plan={...info,o,direct,adapter:adapterFor(url).id,seriesKey:direct?publicUrl(url):info.episodes[0].action?publicUrl(url):info.episodes[0].url};
      phase='ready';message=info.incomplete?`Danh sách chưa đầy đủ: ${info.episodes.length}/${info.total??'?'} tập. Kiểm tra selector hoặc chọn tập hiện tại.`:info.fallback?'Không tìm được danh sách tập; chỉ có trang hiện tại.':`Đã nhận diện ${info.episodes.length} tập.`;persist();
      return snapshot();
    }catch(e){phase='error';message=clean(e);throw new Error(message);}
    finally {if(browser)await browser.close().catch(()=>{});}
  }
  function start(body) {
    if(phase==='blocked')throw new Error('Hàng đợi bị chặn; chỉ phân tích lại khi được cấp quyền tải.');
    if(busy()||!plan)throw new Error('Hãy phân tích URL trước hoặc chờ tác vụ hiện tại hoàn tất.');
    if(body.authorized!==true)throw new Error('Cần xác nhận quyền tải nội dung.');
    if(plan.incomplete&&body.acceptIncomplete!==true)throw new Error('Danh sách chưa đầy đủ. Hãy xác nhận chỉ tải các tập đã nhận diện.');
    if(!Array.isArray(body.episodes)||!body.episodes.length)throw new Error('Chọn ít nhất một tập.');
    const prior=new Map(jobs.map(j=>[j.number,j]));const selected=new Set(body.episodes); const episodes=plan.episodes.filter(e=>selected.has(e.number));
    if(episodes.length!==selected.size)throw new Error('Danh sách tập không hợp lệ.');
    const o={...plan.o,concurrency:integer(body.concurrency,1,4,plan.o.concurrency),retries:integer(body.retries,0,3,plan.o.retries),studioAuto:body.studioAuto===true};
    tools();
    jobs=episodes.map(e=>{const file=outputPath(root,plan.title,plan.seriesKey,e.number);return {...e,file,id:shortHash((plan.direct?plan.seriesKey:e.url)+'\n'+file),status:'queued',attempt:0,progress:'',detail:'',mediaIdentity:prior.get(e.number)?.mediaIdentity};});
    stop=false;paused=false;canceled.clear();seenMedia.clear();runOptions=o;phase='running';message='Đang tải…';persist();
    run=execute(o).catch(e=>{message=clean(e);phase='error';});
    return snapshot();
  }
  async function execute(o) {
    let browser,context,api,idx=0,blocked=false,fatal=false;const batch=[...jobs];
    const notify=async job=>{if(o.studioAuto&&onComplete)try{await onComplete(job);}catch(e){job.detail=(job.detail?job.detail+' · ':'')+'AI: '+clean(e);persist();}};
    const mark=(job,status,detail='')=>{job.status=status;job.detail=detail;history.set(job,status,job.attempt,detail);persist();};
    try {
      if(!plan.direct){api=await getBrowser();const opened=await api.openBrowser(o.headless,o.chrome);browser=opened.browser;context=opened.context;}
      async function work(job){
        if(history.done(job)){job.status='skipped';job.percent=100;job.detail='File đã được tải trước đó.';persist();await notify(job);return;}
        if(existsSync(job.file)){mark(job,'conflict','File đã tồn tại; không ghi đè.');return;}
        for(let attempt=1;attempt<=o.retries+1;attempt++){
          job.attempt=attempt;job.progress='';mark(job,'running');
          try {
            const resolved=explicitSources.get(job.number)||await adapterById(plan.adapter).capture(api,context,job,{...o,returnMediaInfo:true});
            const url=typeof resolved==='string'?resolved:resolved.url;
            const identity=shortHash(publicUrl(url));if((seenMedia.has(identity)&&seenMedia.get(identity)!==job.number)||jobs.some(j=>j.number!==job.number&&j.mediaIdentity===identity&&['done','skipped'].includes(j.status)))throw new Error('Nguồn media trùng tập khác; dừng tập này để tránh tải nhầm.');seenMedia.set(identity,job.number);job.mediaIdentity=identity;
            const duration=typeof resolved==='object'?resolved.duration:null;
            if(stop&&blocked){mark(job,'pending','Đã dừng do giới hạn truy cập.');return;}
            await downloader(url,job.file,t=>{job.progress=t;if(duration>0){const a=t.split(':').map(Number);if(a.length===3&&a.every(Number.isFinite))job.percent=Math.min(99,Math.max(0,(a[0]*3600+a[1]*60+a[2])/duration*100));}},o.timeout*1000);
            job.percent=100;
            mark(job,'done');await notify(job);return;
          }catch(e){
            if(e instanceof Restricted){blocked=true;stop=true;phase='stopping';message='Máy chủ từ chối truy cập hoặc phát hiện DRM; không bắt đầu tập mới.';mark(job,'blocked',clean(e));return;}
            if(e instanceof Transient&&attempt<=o.retries&&!stop){mark(job,'retry',clean(e));await sleep(1000*2**attempt);if(stop){mark(job,'pending','Đã dừng trước khi thử lại.');return;}continue;}
            job.errorCode=e.code||'FAILED';mark(job,'failed',clean(e));return;
          }
        }
      }
      await Promise.all(Array.from({length:Math.min(o.concurrency,batch.length)},async()=>{while(!stop&&idx<batch.length){while(paused&&!stop)await sleep(200);if(stop||idx>=batch.length)break;const job=batch[idx++];if(canceled.has(job.number)){mark(job,'canceled','Đã hủy trước khi tải.');continue;}await work(job);}}));
    }catch(e){fatal=true;stop=true;message=clean(e);}
    finally{
      if(browser)await browser.close().catch(()=>{});
      for(const job of batch)if(['queued','running','retry'].includes(job.status))mark(job,'pending','Chưa hoàn tất; có thể chạy lại.');
      paused=false;phase=fatal?'error':blocked?'blocked':stop?'stopped':'finished';
      if(!fatal)message=blocked?'Đã dừng hàng đợi do giới hạn truy cập hoặc DRM.':stop?'Đã dừng hàng đợi.':`Đã xử lý ${jobs.length} tập: ${jobs.filter(j=>['done','skipped'].includes(j.status)).length} thành công hoặc đã có file.`;persist();
    }
  }
  function pauseQueue(){if(phase==='running'){paused=!paused;message=paused?'Tạm dừng nhận tập mới; các lượt đang chạy vẫn tiếp tục.':'Đã tiếp tục hàng đợi.'; }return snapshot();}
  function cancel(body){const j=jobs.find(j=>j.number===body.number);if(phase!=='running'||j?.status!=='queued')throw new Error('Chỉ hủy được tập đang chờ.');canceled.add(j.number);j.status='canceled';j.detail='Đã hủy trước khi tải.';persist();return snapshot();}
  function setSource(body){if(busy()||!plan||phase==='blocked'||body.authorized!==true)throw new Error('Không thể đặt nguồn khi chưa xác nhận quyền hoặc hàng đợi đang chạy/bị chặn.');const j=jobs.find(x=>x.number===body.number);if(j?.status!=='failed'||!['AMBIGUOUS','NOT_FOUND','EPISODE_UNCONFIRMED'].includes(j.errorCode))throw new Error('Chỉ đặt URL tải chính thức cho tập chưa nhận diện được nguồn.');const url=httpUrl(body.url);if(!mediaType(url))throw new Error('Cần URL MP4/M3U8 hợp lệ.');explicitSources.set(j.number,url);return snapshot();}
  function retry(body){if(busy()||!plan||phase==='blocked')throw new Error('Không thể thử lại lúc này; phân tích lại nếu được phép.');const episodes=jobs.filter(j=>['failed','pending','canceled'].includes(j.status)&&(!body.number||j.number===body.number)).map(j=>j.number);const previous=jobs.filter(j=>!episodes.includes(j.number));start({...runOptions,...body,episodes});jobs.push(...previous);jobs.sort((a,b)=>a.number-b.number);persist();return snapshot();}
  function stopQueue(){paused=false;if(phase==='running'){stop=true;phase='stopping';message='Không bắt đầu tập mới; chờ các lượt tải hiện tại kết thúc.';}return snapshot();}
  return {setCompletionHandler:fn=>{onComplete=fn;},snapshot,analyze,start,stopQueue,pauseQueue,cancel,retry,setSource,list:()=>history.list(),close:async()=>{stopQueue();await run;history.close();}};
}
