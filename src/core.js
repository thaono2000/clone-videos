import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class Restricted extends Error {}
export class Transient extends Error {}
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export function httpUrl(value, base) {
  const u = new URL(value, base);
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw new Error('Chỉ hỗ trợ URL HTTP(S), không chứa thông tin đăng nhập.');
  u.hash = '';
  return u.href;
}
export function mediaType(url) {
  try { const p = new URL(url).pathname; return /\.m3u8$/i.test(p) ? 'hls' : /\.mp4$/i.test(p) ? 'mp4' : null; } catch { return null; }
}
export function selectMedia(current, candidates) {
  const actual = [...new Set(current.filter(u => mediaType(u)))];
  if (actual.length === 1) return actual[0];
  if (actual.length > 1) throw new Error('Nhiều video đang phát; không thể xác định chính xác.');
  const unique = [...new Set(candidates.filter(u => mediaType(u)))];
  if (unique.length === 1) return unique[0];
  if (!unique.length) return null;
  throw new Error('Nhiều playlist, không xác định được video hiện tại; cần selector trình phát hoặc URL trực tiếp.');
}
export function episodeNumber(text) {
  const m = text.match(/第\s*(\d+)\s*集|(?:episode|ep\.?|tập)\s*[:#-]?\s*(\d+)|^\s*(\d+)\s*$/iu);
  const n = m && Number(m[1] || m[2] || m[3]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
export function discoverEpisodes(links, pageUrl, custom = false) {
  const root = new URL(pageUrl); const seen = new Map();
  for (const link of links) {
    let url; try { url = httpUrl(link.href, pageUrl); } catch { continue; }
    const u = new URL(url);
    if (u.origin !== root.origin || (!custom && !/^\/drama\/video\/\d+\/?$/.test(u.pathname))) continue;
    const number = episodeNumber(link.text || '');
    if (!number) continue;
    if (seen.has(number) && seen.get(number).url !== url) throw new Error(`Hai liên kết khác nhau cho tập ${number}; hãy chọn selector cụ thể.`);
    seen.set(number, { number, url });
  }
  return [...seen.values()].sort((a,b) => a.number - b.number);
}
export function safeName(s) {
  return String(s).normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '-').replace(/^\.+|[. ]+$/g, '').trim().slice(0,100) || 'video';
}
export const shortHash = s => createHash('sha256').update(s).digest('hex').slice(0,10);
export function outputPath(root, title, seriesKey, episode) {
  return resolve(root, `${safeName(title)}-${shortHash(seriesKey)}`, `episode-${String(episode).padStart(2,'0')}.mp4`);
}
export class History {
  constructor(path) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, episode INTEGER, file TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER DEFAULT 0, detail TEXT, updated_at TEXT NOT NULL)`);
  }
  get(id) { return this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id); }
  set(job, status, attempts=0, detail='') {
    this.db.prepare(`INSERT INTO jobs VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET file=excluded.file, status=excluded.status, attempts=excluded.attempts, detail=excluded.detail, updated_at=excluded.updated_at`).run(job.id, job.number, job.file, status, attempts, detail, new Date().toISOString());
  }
  done(job) { return this.get(job.id)?.status === 'done' && existsSync(job.file) && statSync(job.file).size > 0; }
  list() { return this.db.prepare('SELECT episode,status,attempts,file,detail,updated_at FROM jobs ORDER BY updated_at DESC').all(); }
  saveWorkspace(value) {this.db.exec('CREATE TABLE IF NOT EXISTS workspace (id INTEGER PRIMARY KEY, data TEXT NOT NULL)');this.db.prepare('INSERT INTO workspace VALUES (1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(JSON.stringify(value));}
  loadWorkspace() {this.db.exec('CREATE TABLE IF NOT EXISTS workspace (id INTEGER PRIMARY KEY, data TEXT NOT NULL)');try{return JSON.parse(this.db.prepare('SELECT data FROM workspace WHERE id=1').get()?.data||'null');}catch{return null;}}
  close() { this.db.close(); }
}
export async function pool(jobs, concurrency, work) {
  let next=0, stopped=false; const results=[];
  await Promise.all(Array.from({length: Math.min(concurrency,jobs.length)}, async () => {
    while (!stopped && next < jobs.length) {
      const job = jobs[next++];
      try { results.push({ job, status: await work(job) }); }
      catch (e) { if (e instanceof Restricted) stopped=true; results.push({job,status:'failed',error:e.message}); }
    }
  }));
  for (;next<jobs.length;next++) results.push({job:jobs[next],status:'not started'});
  return results;
}
