import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { History, httpUrl, mediaType, outputPath, shortHash, pool, sleep, Restricted, Transient } from './core.js';
import { checkTools, download } from './download.js';

const HELP=`Local Video Downloader — CLI\n\nnode src/cli.js URL --authorized [options]\nnode src/cli.js --history\n\n--authorized            Xác nhận có quyền tải và lưu nội dung\n--single                Chỉ tải trang/tập hiện tại\n--discover-only         Chỉ liệt kê liên kết tập, chưa tải\n--output PATH           Mặc định: ~/Downloads/video-downloader\n--concurrency N         Tải song song 1–4 (mặc định 2)\n--retries N             Số lần thử lại lỗi mạng (mặc định 2, tối đa 3)\n--wait N                Thời gian chờ phát hiện media (giây, mặc định 20)\n--timeout N             Giới hạn mỗi lần tải (giây, mặc định 900)\n--headless              Ẩn cửa sổ trình duyệt\n--chrome                Dùng Google Chrome đã cài trên máy\n--episode-selector CSS  Selector thẻ <a> liên kết tập\n--open-list CSS         Selector nút mở danh sách tập\n--play-selector CSS     Selector nút Play\n--video-selector CSS    Selector video hiện tại (mặc định video)\n--from N --to N         Khoảng tập (bao gồm hai đầu)\n--title NAME            Tên thư mục series\n--history               Xem trạng thái SQLite\n--help                  Trợ giúp\n\nKhông vượt quyền truy cập, CAPTCHA, paywall hoặc DRM. Không chuyển cookie/header xác thực sang FFmpeg.\n`;
async function main(){
  const {values:o,positionals}=parseArgs({allowPositionals:true,options:{authorized:{type:'boolean'},single:{type:'boolean'},'discover-only':{type:'boolean'},output:{type:'string'},concurrency:{type:'string',default:'2'},retries:{type:'string',default:'2'},wait:{type:'string',default:'20'},timeout:{type:'string',default:'900'},headless:{type:'boolean'},chrome:{type:'boolean'},'episode-selector':{type:'string'},'open-list':{type:'string'},'play-selector':{type:'string'},'video-selector':{type:'string'},from:{type:'string'},to:{type:'string'},title:{type:'string'},history:{type:'boolean'},help:{type:'boolean'}}});
  if(o.help||(!positionals.length&&!o.history)){console.log(HELP);return;}
  const root=resolve(o.output||resolve(homedir(),'Downloads/video-downloader'));
  const history=new History(resolve(root,'.download-state','history.sqlite'));
  let browser;
  try {
    if(o.history){console.table(history.list());return;}
    if(!o.authorized)throw new Error('Thêm --authorized sau khi xác nhận có quyền lưu nội dung.');
    if(positionals.length!==1)throw new Error('Nhập đúng một URL.');
    const url=httpUrl(positionals[0]);
    for(const [k,min,max] of [['concurrency',1,4],['retries',0,3],['wait',1,120],['timeout',10,7200],['from',1,10000],['to',1,10000]]){
      if(o[k]===undefined)continue;const n=Number(o[k]);if(!Number.isInteger(n)||n<min||n>max)throw new Error(`--${k} phải là số nguyên từ ${min} đến ${max}.`);o[k]=n;
    }
    if((o.from||1)>(o.to||10000))throw new Error('--from không được lớn hơn --to.');
    if(!o['discover-only'])checkTools();
    let info,context,capture;
    const direct=mediaType(url);
    if(direct)info={title:'video',episodes:[{number:1,url}]};
    else {const api=await import('./browser.js');({browser,context}=await api.openBrowser(Boolean(o.headless),Boolean(o.chrome)));capture=api.capture;info=await api.discover(context,url,o);}
    if(info.incomplete&&!o.single&&!o['discover-only'])throw new Error('Danh sách tập chưa đầy đủ. Dùng --discover-only để kiểm tra hoặc --single nếu chỉ tải tập hiện tại.');
    if(info.fallback) console.log('Không tìm thấy liên kết tập; chỉ xử lý trang hiện tại.');
    const seriesKey=direct?new URL(url).origin+new URL(url).pathname:info.episodes[0].url;
    const title=o.title||info.title;
    const episodes=info.episodes.filter(e=>e.number>=(o.from||1)&&e.number<=(o.to||10000));
    console.log(`Phát hiện ${info.episodes.length} tập; chọn ${episodes.length}.`);
    if(!episodes.length)throw new Error('Không có tập trong khoảng đã chọn.');
    if(o['discover-only']){console.table(episodes.map(e=>({episode:e.number,page:new URL(e.url).origin+new URL(e.url).pathname})));return;}
    const jobs=episodes.map(e=>{const file=outputPath(root,title,seriesKey,e.number);return {...e,file,id:shortHash((direct?seriesKey:e.url)+'\n'+file)};});
    const results=await pool(jobs,o.concurrency,async job=>{
      if(history.done(job)){console.log(`[${job.number}] Bỏ qua: đã tải.`);return 'skipped';}
      if(existsSync(job.file)){history.set(job,'conflict',0,'File đã tồn tại; không ghi đè.');throw new Error('File đã tồn tại nhưng lịch sử không xác nhận hoàn tất.');}
      for(let attempt=1;attempt<=o.retries+1;attempt++){
        history.set(job,'running',attempt);console.log(`[${job.number}] Bắt đầu lần ${attempt}.`);
        let last=0;
        try {
          const stream=direct?job.url:await capture(context,job,o);
          await download(stream,job.file,t=>{if(Date.now()-last>3000){last=Date.now();console.log(`[${job.number}] Đã xử lý ${t}`);}},o.timeout*1000);
          history.set(job,'done',attempt);console.log(`[${job.number}] Hoàn tất: ${job.file}`);return 'done';
        }catch(e){
          if(e instanceof Transient&&attempt<=o.retries){history.set(job,'retry',attempt,e.message);await sleep(1000*2**attempt);continue;}
          // Do not persist browser error messages which may contain signed URLs.
          const message=(e instanceof Restricted||e instanceof Transient)?e.message:String(e.message).replace(/https?:\/\/[^\s"'<>]+/g,'[URL]');
          history.set(job,e instanceof Restricted?'blocked':'failed',attempt,message.slice(0,500));console.error(`[${job.number}] ${message}`);
          if(e instanceof Restricted)throw e;throw new Error(message);
        }
      }
    });
    for(const r of results)if(r.status==='not started')history.set(r.job,'pending',0,'Dừng hàng đợi do giới hạn truy cập.');
    console.table(results.map(r=>({episode:r.job.number,status:r.status,error:r.error||''})));
    if(results.some(r=>['failed','not started'].includes(r.status)))process.exitCode=1;
  } finally {if(browser)await browser.close();history.close();}
}
main().catch(e=>{console.error(String(e.message).replace(/https?:\/\/[^\s"'<>]+/g,'[URL]'));process.exitCode=1;});
