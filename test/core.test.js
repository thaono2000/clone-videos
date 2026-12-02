import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverEpisodes, selectMedia, History, Restricted, pool, safeName, outputPath } from '../src/core.js';
import { inspectPlaylist } from '../src/download.js';

test('episode links sorted and deduplicated; ignore unrelated origins and links',()=>{
  const links=[{href:'/drama/video/33/',text:'Series 第3集'},{href:'/drama/video/11/',text:'Series 第1集'},{href:'/drama/video/11/',text:'第1集'},{href:'https://other.test/drama/video/22/',text:'第2集'},{href:'/search',text:'第4集'}];
  assert.deepEqual(discoverEpisodes(links,'https://example.test/drama/video/11/').map(e=>e.number),[1,3]);
});
test('media selection prefers actual video, fails closed on ambiguous preloads',()=>{
  const a='https://a.test/a.m3u8?token=1',b='https://a.test/b.m3u8';
  assert.equal(selectMedia([a],[a,b]),a);assert.equal(selectMedia([], [b,b]),b);assert.throws(()=>selectMedia([], [a,b]),/Nhiều playlist/);
});
test('playlist checks VOD, encryption format and child URLs',()=>{
  const base='https://a.test/master.m3u8';
  assert.deepEqual(inspectPlaylist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nchild.m3u8',base),['https://a.test/child.m3u8']);
  assert.deepEqual(inspectPlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:2,\nseg.ts\n#EXT-X-ENDLIST',base),[]);
  assert.throws(()=>inspectPlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key"\n#EXT-X-ENDLIST',base),Restricted);
  assert.throws(()=>inspectPlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,KEYFORMAT="com.apple.streamingkeydelivery",URI="key"\n#EXT-X-ENDLIST',base),Restricted);
  assert.throws(()=>inspectPlaylist('#EXTM3U\n#EXTINF:2,\nseg.ts',base),/livestream/);
  assert.throws(()=>inspectPlaylist('#EXTM3U\nfile:///etc/passwd\n#EXT-X-ENDLIST',base));
});
test('SQLite history persists and only skips a completed existing nonempty file',()=>{
  const dir=mkdtempSync(join(tmpdir(),'vdl-'));const job={id:'a',number:1,file:join(dir,'video.mp4')};
  try{let h=new History(join(dir,'db.sqlite'));h.set(job,'done',1);assert.equal(h.done(job),false);writeFileSync(job.file,'test');assert.equal(h.done(job),true);h.close();h=new History(join(dir,'db.sqlite'));assert.equal(h.done(job),true);h.close();}finally{rmSync(dir,{recursive:true,force:true});}
});
test('pool honors concurrency and stops pending jobs on access denial',async()=>{
  let active=0,max=0;const jobs=[1,2,3,4];const results=await pool(jobs,2,async job=>{active++;max=Math.max(max,active);try{if(job===1)throw new Restricted('blocked');await new Promise(r=>setTimeout(r,20));return 'done';}finally{active--;}});assert.ok(max<=2);assert.ok(results.some(r=>r.status==='not started'));
});
test('output safe title and different series names',()=>{assert.equal(safeName('../test:abc'),' -test-abc'.trim());assert.notEqual(outputPath('/tmp','Title','A',1),outputPath('/tmp','Title','B',1));});
