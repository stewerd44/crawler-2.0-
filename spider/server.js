import http from 'node:http';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
import { runTask } from './crawler.js';

const DB = process.env.DB_PATH || './spider.db';
const db = new DatabaseSync(DB);
db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;');
db.exec(`CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY AUTOINCREMENT, spec TEXT, status TEXT, pages INTEGER DEFAULT 0, queued INTEGER DEFAULT 0, results TEXT DEFAULT '[]', log TEXT DEFAULT '[]', created INTEGER);`);
db.prepare("UPDATE tasks SET status='queued' WHERE status='running'").run(); // resume after restart

const cancelled = new Set();
const logs = new Map();
let busy = false;
let current = { seq: 0 }, lastViewed = 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clean = (html, url) => '<base href="' + url.replace(/"/g, '%22') + '" target="_blank">' +
  html.slice(0, 600000).replace(/<(script|iframe|object|embed)[\s\S]*?<\/\1>/gi, '').replace(/<(script|iframe|object|embed)[^>]*>/gi, '').replace(/\son\w+\s*=\s*("[^"]*"|'[^']*')/gi, '');
let ackSeq = 0;
const onPage = async p => {
  current = { seq: current.seq + 1, url: p.url, title: p.title, at: Date.now(), html: clean(p.html, p.url) };
  const seq = current.seq, until = Date.now() + 40000;
  // hold the crawler until the viewer has finished scrolling this page (or leaves / times out)
  while (Date.now() - lastViewed < 5000 && ackSeq < seq && Date.now() < until) await sleep(150);
};

async function worker() {
  if (busy) return; busy = true;
  try {
    for (let t; (t = db.prepare("SELECT * FROM tasks WHERE status='queued' ORDER BY id LIMIT 1").get());) {
      db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(t.id);
      const lg = []; logs.set(t.id, lg);
      const flush = () => db.prepare('UPDATE tasks SET log=? WHERE id=?').run(JSON.stringify(lg.slice(-60)), t.id);
      let status;
      try {
        status = await runTask(JSON.parse(t.spec),
          m => { lg.push(m); if (lg.length % 3 === 0) flush(); },
          u => db.prepare('UPDATE tasks SET pages=?, queued=?, results=COALESCE(?,results) WHERE id=?').run(u.pages, u.queued, u.results ? JSON.stringify(u.results) : null, t.id),
          () => cancelled.has(t.id), onPage);
      } catch (e) { status = 'error: ' + e.message; }
      flush();
      db.prepare('UPDATE tasks SET status=? WHERE id=?').run(status, t.id);
    }
  } finally { busy = false; }
}

const INDEX = fs.readFileSync('./public/index.html');
const json = (res, code, o, req) => {
  const body = JSON.stringify(o);
  if (req && body.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    res.writeHead(code, { 'content-type': 'application/json', 'content-encoding': 'gzip' }); return res.end(zlib.gzipSync(body, { level: 3 }));
  }
  res.writeHead(code, { 'content-type': 'application/json' }); res.end(body);
};
const view = r => ({ id: r.id, ...JSON.parse(r.spec), status: r.status, pages: r.pages, queued: r.queued, results: JSON.parse(r.results), log: JSON.parse(r.log), created: r.created });

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(INDEX); }
  if (req.method === 'GET' && url.pathname === '/api/tasks') return json(res, 200, db.prepare('SELECT * FROM tasks ORDER BY id DESC LIMIT 25').all().map(view), req);
  if (req.method === 'GET' && url.pathname === '/api/current') {
    lastViewed = Date.now();
    if (url.searchParams.get('seq') == current.seq) return json(res, 200, { seq: current.seq, age: Date.now() - (current.at || 0) });
    return json(res, 200, { ...current, age: Date.now() - (current.at || 0) }, req);
  }
  if (req.method === 'POST' && url.pathname === '/api/viewed') { ackSeq = Math.max(ackSeq, +url.searchParams.get('seq') || 0); return json(res, 200, { ok: true }); }
  if (req.method === 'POST' && url.pathname === '/api/tasks') {
    let body = ''; for await (const c of req) body += c;
    let b; try { b = JSON.parse(body); } catch { return json(res, 400, { error: 'bad json' }); }
    const query = String(b.query || '').trim(); if (!query) return json(res, 400, { error: 'query required' });
    const terms = String(b.lookFor || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    const spec = { query, terms: terms.length ? terms : [], regex: b.regex ? String(b.regex) : '', stopOnFirst: b.stopOnFirst !== false,
      maxPages: Math.min(+b.maxPages || 60, 500), maxSeconds: Math.min(+b.maxSeconds || 180, 3600), maxDepth: Math.min(Number.isFinite(+b.maxDepth) && b.maxDepth !== undefined && b.maxDepth !== '' ? +b.maxDepth : 2, 4) };
    if (spec.regex) try { new RegExp(spec.regex); } catch { return json(res, 400, { error: 'invalid regex' }); }
    if (!spec.terms.length && !spec.regex) spec.terms = query.toLowerCase().split(/\s+/).filter(w => w.length > 2);
    const id = db.prepare('INSERT INTO tasks(spec,status,created) VALUES(?,?,?)').run(JSON.stringify(spec), 'queued', Date.now()).lastInsertRowid;
    worker(); return json(res, 201, { id: Number(id) });
  }
  const m = url.pathname.match(/^\/api\/tasks\/(\d+)\/cancel$/);
  if (req.method === 'POST' && m) { cancelled.add(+m[1]); db.prepare("UPDATE tasks SET status='cancelled' WHERE id=? AND status='queued'").run(+m[1]); return json(res, 200, { ok: true }); }
  json(res, 404, { error: 'not found' });
}).listen(process.env.PORT || 8080, '0.0.0.0', () => { console.log('spider up'); worker(); });
