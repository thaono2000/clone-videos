import { mediaType } from '../core.js';
// Each provider owns the discovery and capture contract. Add only adapters for supported, authorized sources.
export const adapters=[
 {id:'direct',supports:url=>!!mediaType(url),discover:async(_api,_context,url)=>({title:'video',episodes:[{number:1,url}],fallback:false}),capture:async(_api,_context,episode)=>episode.url},
 {id:'generic',supports:()=>true,discover:(api,context,url,options)=>api.discover(context,url,options),capture:(api,context,episode,options)=>api.capture(context,episode.action?episode:episode.url,options)}
];
export function adapterFor(url){return adapters.find(a=>a.supports(url));}
export function adapterById(id){return adapters.find(a=>a.id===id)||adapters[adapters.length-1];}
