import { httpUrl, mediaType } from '../core.js';

export function yeguodjPlayerSource(pageUrl,message) {
  try {
    const host=new URL(pageUrl).hostname;
    if(host!=='yeguodj.com'&&!host.endsWith('.yeguodj.com'))return null;
    const source=String(message).match(/^\[player\]\s*使用\s*寄生HLS播放\s+(https?:\/\/[^\s"'<>]+)/u)?.[1];
    if(!source)return null;
    const url=httpUrl(source);
    return mediaType(url)?url:null;
  }catch{return null;}
}
