import { httpUrl, mediaType } from '../core.js';
export class MediaError extends Error {constructor(code,message){super(message);this.code=code;}}
export function playlistReferences(body,base) {
 const refs=[];let variant=false;
 const add=(value,playlist)=>{try{const url=httpUrl(value,base);refs.push({url,playlist:playlist||mediaType(url)==='hls'});}catch{}};
 for(const raw of body.split(/\r?\n/)){const line=raw.trim();if(line.startsWith('#EXT-X-STREAM-INF:')){variant=true;continue;}
  if(/^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF):/i.test(line)){const uri=line.match(/URI="([^"]+)"/i)?.[1];if(uri)add(uri,true);continue;}
  if(/^#EXT-X-MAP:/i.test(line)){const uri=line.match(/URI="([^"]+)"/i)?.[1];if(uri)add(uri,false);continue;}
  if(line&&!line.startsWith('#')){add(line,variant);variant=false;}
 }
 return refs;
}
function activePlaylists(candidates,requests,playlists) {
 const available=new Set(candidates),requested=new Set(requests),parents=new Set();
 for(const url of available)for(const ref of playlists.get(url)||[])if(ref.playlist&&available.has(ref.url))parents.add(ref.url);
 const reachesMedia=(url,seen=new Set())=>{if(seen.has(url))return false;seen.add(url);return (playlists.get(url)||[]).some(ref=>ref.playlist?(available.has(ref.url)&&reachesMedia(ref.url,seen)):requested.has(ref.url));};
 return [...available].filter(url=>!parents.has(url)&&reachesMedia(url));
}
export function resolveMedia(players,candidates,{final=false,requests=[],playlists=new Map(),playerSources=[],playerSourcePending=false,playerSourceAmbiguous=false}={}) {
 const visible=players.filter(p=>p.visible&&!p.ended);
 const active=visible.filter(p=>!p.paused&&p.readyState>=2);
 const chosen=active.length?active:visible.length===1?visible:[];
 const urls=[...new Set(chosen.flatMap(p=>[p.currentSrc,p.src,p.declared].filter(u=>mediaType(u))))];
 if(urls.length===1)return {url:urls[0],evidence:'active-player'};
 if(urls.length>1){if(final)throw new MediaError('AMBIGUOUS','Trình phát có nhiều nguồn khác nhau; chọn selector chính xác.');return null;}
 const all=[...new Set(candidates.filter(u=>mediaType(u)))];
 if(visible.length===1&&active.length===1&&visible[0].currentSrc?.startsWith('blob:')){
  if(playerSourceAmbiguous){if(final)throw new MediaError('AMBIGUOUS','Player báo nhiều nguồn media khác nhau.');return null;}
  if(playerSources.length===1)return {url:playerSources[0],evidence:'active-player-console'};
  if(playerSourcePending){if(final)throw new MediaError('AMBIGUOUS','Nguồn media do player báo chưa có response xác minh.');return null;}
  const matches=activePlaylists(all,requests,playlists);
  if(matches.length===1)return {url:matches[0],evidence:'active-player-network'};
  if(matches.length>1){if(final)throw new MediaError('AMBIGUOUS',`Có ${all.length} playlist/media khớp với luồng đang phát.`);return null;}
  // A lone request after playback starts is useful when the site does not expose an HLS manifest body.
  if(all.length===1)return {url:all[0],evidence:'active-player-network'};
 }
 if(final){if(all.length>1||visible.length>1||visible.some(p=>p.currentSrc?.startsWith('blob:')))throw new MediaError('AMBIGUOUS',`Có ${all.length} playlist/media nhưng chưa xác minh được nguồn của trình phát. Cần selector hoặc URL tải chính thức.`);
 if(all.length===1&&visible.length===1&&!visible[0].currentSrc)return {url:all[0],evidence:'single-candidate'};
 throw new MediaError('NOT_FOUND','Không tìm thấy nguồn media xác định được.');}
 return null;
}
