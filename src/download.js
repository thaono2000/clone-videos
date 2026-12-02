import { spawn, spawnSync } from 'node:child_process';
import { mkdir, stat, unlink, link } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { httpUrl, mediaType, Restricted, Transient } from './core.js';

export function checkTools() {
  for (const command of ['ffmpeg','ffprobe']) if (spawnSync(command,['-version'],{stdio:'ignore'}).status !== 0) throw new Error(`Thiếu ${command}. Cài bằng brew install ffmpeg.`);
}
export function inspectPlaylist(body, base) {
  if (!body.trimStart().startsWith('#EXTM3U')) throw new Error('Phản hồi không phải playlist HLS.');
  const children=[]; let variant=false;
  for (const raw of body.split(/\r?\n/)) {
    const line=raw.trim();
    if (/^#EXT-X-(?:SESSION-)?KEY:/i.test(line)) {
      const method=line.match(/(?:[:,])METHOD=([^,]+)/i)?.[1];
      const format=line.match(/(?:[:,])KEYFORMAT="([^"]+)"/i)?.[1];
      if (!['NONE','AES-128'].includes(method) || (format && format !== 'identity')) throw new Restricted('Playlist dùng cơ chế bảo vệ không được hỗ trợ.');
      const uri=line.match(/(?:[:,])URI="([^"]+)"/i)?.[1];
      if(uri) httpUrl(uri,base);
    }
    if (line.startsWith('#EXT-X-STREAM-INF:')) {variant=true;continue;}
    if (/^#EXT-X-(MEDIA|I-FRAME-STREAM-INF):/.test(line)) {
      const uri=line.match(/(?:[:,])URI="([^"]+)"/)?.[1]; if(uri) children.push(httpUrl(uri,base));
    }
    if (line && !line.startsWith('#')) { const url=httpUrl(line,base); if(variant) children.push(url); variant=false; }
  }
  if (!children.length && !/^#EXT-X-ENDLIST\s*$/m.test(body)) throw new Error('Không hỗ trợ livestream hoặc playlist chưa hoàn tất.');
  return children;
}
export async function preflight(url,visited=new Set(),depth=0) {
  if (mediaType(url)!=='hls' && !depth) return;
  if(visited.has(url)) return;
  if(depth>4||visited.size>=32) throw new Error('Cấu trúc playlist vượt giới hạn kiểm tra.');
  visited.add(url);
  let response;
  try { response=await fetch(url,{signal:AbortSignal.timeout(15000),redirect:'follow'}); }
  catch { throw new Transient('Không thể kết nối để kiểm tra playlist.'); }
  if([401,403,429,451].includes(response.status)) throw new Restricted(`Máy chủ từ chối playlist (${response.status}).`);
  if(response.status>=500) throw new Transient(`Máy chủ lỗi ${response.status}.`);
  if(!response.ok) throw new Error(`Playlist không khả dụng (${response.status}).`);
  const body=await response.text(); if(body.length>4_000_000) throw new Error('Playlist quá lớn.');
  for(const child of inspectPlaylist(body,response.url||url)) await preflight(child,visited,depth+1);
}
function runProcess(command,args,onProgress,timeout=900000) {
  return new Promise((resolve,reject)=>{
    const p=spawn(command,args,{stdio:['ignore','pipe','pipe']}); let stderr='',stdout='',buf='',timedOut=false;
    const timer=setTimeout(()=>{timedOut=true;p.kill('SIGKILL');},timeout);
    p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8');
    p.stdout.on('data',s=>{stdout=(stdout+s).slice(-16000);buf+=s;const lines=buf.split('\n');buf=lines.pop();for(const line of lines) {if(line.startsWith('out_time=')) onProgress?.(line.slice(9).trim());}});
    p.stderr.on('data',s=>{stderr=(stderr+s).slice(-48000);});
    p.on('error',()=>{clearTimeout(timer);reject(new Error(`Không chạy được ${command}.`));});
    p.on('close',code=>{clearTimeout(timer);if(/\b(?:401 Unauthorized|403 Forbidden|429 Too Many Requests|451 Unavailable|HTTP error (?:401|403|429|451))\b/i.test(stderr)) return reject(new Restricted('Máy chủ từ chối tải media.'));if(timedOut)return reject(new Transient('Quá thời gian tải.'));if(code===0)return resolve(stdout);if(/timed? ?out|connection (?:reset|refused)|network is unreachable|HTTP error 5\d\d|server returned 5\d\d|temporary failure/i.test(stderr))return reject(new Transient('Lỗi mạng hoặc máy chủ tạm thời.'));reject(new Error(`${command} thất bại (exit ${code}); kiểm tra định dạng hoặc quyền tải.`));});
  });
}
export async function download(url,file,onProgress=()=>{},timeout=900000) {
  url=httpUrl(url);
  await preflight(url);
  await mkdir(dirname(file),{recursive:true});
  const tmp=`${file}.${randomUUID()}.part.mp4`;
  try {
    await runProcess('ffmpeg',['-nostdin','-hide_banner','-loglevel','error','-xerror','-progress','pipe:1','-nostats','-protocol_whitelist','http,https,tcp,tls,crypto','-rw_timeout','20000000','-i',url,'-map','0:v:0','-map','0:a:0?','-c','copy','-movflags','+faststart','-n',tmp],onProgress,timeout);
    const probe=await runProcess('ffprobe',['-v','error','-select_streams','v:0','-show_entries','stream=codec_type:format=duration','-of','json',tmp],null,30000);
    const parsed=JSON.parse(probe);
    if(!(await stat(tmp)).size||!parsed.streams?.some(s=>s.codec_type==='video')||!(Number(parsed.format?.duration)>0)) throw new Error('File đầu ra không có video hợp lệ.');
    await link(tmp,file).catch(e=>{if(e.code==='EEXIST')throw new Error('File đích đã tồn tại; không ghi đè.');throw e;});
  } finally { await unlink(tmp).catch(()=>{}); }
}
