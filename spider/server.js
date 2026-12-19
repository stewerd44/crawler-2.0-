import http from 'node:http';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { runTask } from './crawler.js';
import { appendToDoc } from './gdoc.js';

const DB = process.env.DB_PATH || './spider.db';
const db = new DatabaseSync(DB);
db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;');
db.exec(`CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY AUTOINCREMENT, spec TEXT, status TEXT, pages INTEGER DEFAULT 0, queued INTEGER DEFAULT 0, results TEXT DEFAULT '[]', log TEXT DEFAULT '[]', created INTEGER);`);
db.prepare("UPDATE tasks SET status='queued' WHERE status='running'").run(); // resume after restart

db.exec('CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT)');
let on = (db.prepare("SELECT v FROM settings WHERE k='on'").get() || { v: '1' }).v === '1';
const cancelled = new Set();
const logs = new Map();
let busy = false;
let current = { seq: 0 }, lastViewed = 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clean = (html, url) => '<base href="' + url.replace(/"/g, '%22') + '" target="_blank">' +
  html.replace(/<(script|iframe|object|embed)[\s\S]*?<\/\1>/gi, '').replace(/<(script|iframe|object|embed)[^>]*>/gi, '').replace(/\son\w+\s*=\s*("[^"]*"|'[^']*')/gi, '');
const onPage = async p => {
  current = { seq: current.seq + 1, url: p.url, title: p.title, at: Date.now(), html: clean(p.html, p.url) };
  if (Date.now() - lastViewed < 5000) await sleep(2500); // let the viewer watch the page scroll
};

async function worker() {
  if (busy) return; busy = true;
  try {
    for (let t; on && (t = db.prepare("SELECT * FROM tasks WHERE status='queued' ORDER BY id LIMIT 1").get());) {
      db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(t.id);
      const lg = []; logs.set(t.id, lg);
      const flush = () => db.prepare('UPDATE tasks SET log=? WHERE id=?').run(JSON.stringify(lg.slice(-500)), t.id);
      let status;
      try {
        status = await runTask(JSON.parse(t.spec),
          m => { lg.push(m); if (lg.length % 3 === 0) flush(); },
          u => db.prepare('UPDATE tasks SET pages=?, queued=?, results=COALESCE(?,results) WHERE id=?').run(u.pages, u.queued, u.results ? JSON.stringify(u.results) : null, t.id),
          () => cancelled.has(t.id) || !on, onPage);
      } catch (e) { status = 'error: ' + e.message; }
      const spec = JSON.parse(t.spec);
      if (spec.doc && status !== 'cancelled') {
        try { await appendToDoc(spec.doc, spec, JSON.parse(db.prepare('SELECT results FROM tasks WHERE id=?').get(t.id).results), status); lg.push('Saved to Google Doc'); }
        catch (e) { lg.push('Google Doc failed: ' + e.message); }
      }
      flush();
      db.prepare('UPDATE tasks SET status=? WHERE id=?').run(status, t.id);
    }
  } finally { busy = false; }
}

const INDEX = fs.readFileSync('./public/index.html');
const send = (req, res, code, type, body) => {
  const h = { 'content-type': type };
  if (body.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) { h['content-encoding'] = 'gzip'; h.vary = 'accept-encoding'; body = zlib.gzipSync(body); }
  res.writeHead(code, h); res.end(body);
};
const json = (res, code, o) => send(res.req, res, code, 'application/json', Buffer.from(JSON.stringify(o)));
const view = r => ({ id: r.id, ...JSON.parse(r.spec), status: r.status, pages: r.pages, queued: r.queued, results: JSON.parse(r.results), log: JSON.parse(r.log), created: r.created });

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/') return send(req, res, 200, 'text/html', INDEX);
  if (req.method === 'GET' && url.pathname === '/api/tasks') return json(res, 200, db.prepare('SELECT * FROM tasks ORDER BY id DESC LIMIT 50').all().map(view));
  if (req.method === 'GET' && url.pathname === '/api/current') {
    lastViewed = Date.now();
    if (url.searchParams.get('seq') == current.seq) return json(res, 200, { seq: current.seq, running: busy, age: Date.now() - (current.at || 0) });
    return json(res, 200, { ...current, running: busy, age: Date.now() - (current.at || 0) });
  }
  const ex = url.pathname.match(/^\/api\/export(?:\/(\d+))?$/);
  if (req.method === 'GET' && ex) {
    const rows = (ex[1] ? db.prepare('SELECT * FROM tasks WHERE id=?').all(+ex[1]) : db.prepare('SELECT * FROM tasks ORDER BY id').all()).map(view);
    const md = rows.map(t => `# #${t.id} ${t.query} (${t.status}, ${new Date(t.created).toISOString()})\n\n` +
      (t.results.length ? t.results.map(r => `- ${r.title || r.url}\n  ${r.url}\n  ${r.snippet}\n`).join('\n') : 'Nothing found.\n')).join('\n');
    res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'content-disposition': 'attachment; filename="crawler-results.md"' });
    return res.end(md);
  }
  if (url.pathname === '/api/power') {
    if (req.method === 'POST') {
      on = !on; db.prepare("INSERT OR REPLACE INTO settings(k,v) VALUES('on',?)").run(on ? '1' : '0');
      if (on) worker();
    }
    return json(res, 200, { on });
  }
  if (req.method === 'POST' && url.pathname === '/api/tasks') {
    let body = ''; for await (const c of req) body += c;
    let b; try { b = JSON.parse(body); } catch { return json(res, 400, { error: 'bad json' }); }
    const query = String(b.query || '').trim(); if (!query) return json(res, 400, { error: 'query required' });
    const terms = String(b.lookFor || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    const spec = { query, doc: String(b.doc || '').trim(), terms: terms.length ? terms : [], regex: b.regex ? String(b.regex) : '', stopOnFirst: b.stopOnFirst !== false,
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
