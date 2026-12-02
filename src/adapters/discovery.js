import { episodeNumber,httpUrl } from '../core.js';
export function parseTotal(text='') {
 const m=text.match(/(?:全|共)\s*(\d+)\s*[集话]|(?:total\s*)?(\d+)\s*(?:episodes|tập)\b/iu);
 const n=Number(m?.[1]||m?.[2]);return Number.isInteger(n)&&n>0&&n<=10000?n:null;
}
export function normalizeEpisodes(rows,pageUrl,{custom=false,total=null}={}) {
 const root=new URL(pageUrl), seen=new Map(), conflicts=new Set();
 for(const row of rows){
  const number=episodeNumber(row.text||''); if(!number||number>10000||(total&&number>total))continue;
  let url=root.href, action=null;
  if(row.href&&row.href!=='#') {try{url=httpUrl(row.href,root.href);}catch{continue;}const u=new URL(url);if(u.origin!==root.origin||(!custom&&!row.grouped&&!/\/(?:video|episode|episodes|watch|play|ep)(?:\/|[-_])/i.test(u.pathname)))continue;}
  else if(row.selector&&(custom||row.grouped)) action={selector:row.selector,index:row.index,text:row.text};
  else continue;
  const e={number,url,...(action?{action}:{})};
  if(seen.has(number)&&JSON.stringify(seen.get(number))!==JSON.stringify(e))conflicts.add(number);else seen.set(number,e);
 }
 for(const n of conflicts)seen.delete(n);
 return {episodes:[...seen.values()].sort((a,b)=>a.number-b.number),conflicts:[...conflicts]};
}
export function discoveryResult(rows,url,title,opts={},text='') {
 const total=parseTotal(text),{episodes,conflicts}=normalizeEpisodes(rows,url,{custom:!!opts['episode-selector'],total});
 const fallback=!opts.single&&!episodes.length;
 const selected=opts.single||fallback?[{url,number:episodeNumber(title)||1}]:episodes;
 const incomplete=!opts.single&&(fallback||conflicts.length>0||(total!==null&&(selected.length!==total||selected.some((e,i)=>e.number!==i+1))));
 return {title:title.replace(/\s*第\s*\d+\s*集.*$/u,'')||'video',episodes:selected,fallback,total,conflicts,incomplete,adapter:'generic'};
}
