import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { createServer } from 'node:http';
import { download } from '../src/download.js';
import { Restricted } from '../src/core.js';

test('FFmpeg integration: local generated HLS, no overwrite, blocked response', {timeout:30000},async()=>{
  const dir=mkdtempSync(join(tmpdir(),'vdl-integration-'));
  const result=spawnSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=160x90:rate=10','-t','2','-c:v','libx264','-g','10','-f','hls','-hls_time','1','-hls_list_size','0',join(dir,'index.m3u8')]);
  assert.equal(result.status,0,result.stderr?.toString());
  const server=createServer((req,res)=>{if(req.url==='/blocked.m3u8'){res.writeHead(403);return res.end();}try{res.end(readFileSync(join(dir,basename(req.url))));}catch{res.writeHead(404);res.end();}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  try{const base=`http://127.0.0.1:${server.address().port}`;const file=join(dir,'out.mp4');await download(base+'/index.m3u8',file);assert.ok(existsSync(file));await assert.rejects(download(base+'/index.m3u8',file),/không ghi đè/);await assert.rejects(download(base+'/blocked.m3u8',join(dir,'blocked.mp4')),Restricted);assert.ok(!existsSync(join(dir,'blocked.mp4')));}finally{server.closeAllConnections();await new Promise(r=>server.close(r));rmSync(dir,{recursive:true,force:true});}
});
