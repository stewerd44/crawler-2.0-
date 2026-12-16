import { search } from './search.js';

const UA = 'Mozilla/5.0 (compatible; SpiderBot/1.0)';
const robotsCache = new Map();
const lastHit = new Map();

const sleep = ms => new Promise(r => setTimeout(r, ms));
const dec = s => s.replace(/&amp;/g,'&').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&nbsp;/g,' ').replace(/&lt;/g,'<').replace(/&gt;/g,'>');

async function allowed(u) {
  const { origin, pathname } = new URL(u);
  if (!robotsCache.has(origin)) {
    let rules = [];
    try {
      const r = await fetch(origin + '/robots.txt', { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(3000) });
      if (r.ok) {
        let applies = false;
        for (const line of (await r.text()).split('\n')) {
          const [k, ...v] = line.split('#')[0].split(':'); const val = v.join(':').trim();
          if (/^user-agent$/i.test(k.trim())) applies = val === '*';
          else if (applies && /^disallow$/i.test(k.trim()) && val) rules.push(val);
        }
      }
    } catch {}
    robotsCache.set(origin, rules);
  }
  return !robotsCache.get(origin).some(p => pathname.startsWith(p));
}

async function fetchPage(url) {
  if (!(await allowed(url))) return null;
  const host = new URL(url).host;
  const wait = (lastHit.get(host) || 0) + 1000 - Date.now();
  if (wait > 0) await sleep(wait);
  lastHit.set(host, Date.now());
  const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html,text/plain' }, redirect: 'follow', signal: AbortSignal.timeout(6000) });
  const type = r.headers.get('content-type') || '';
  if (!r.ok || !/text\/(html|plain)|xhtml/.test(type)) return null;
  const html = (await r.text()).slice(0, 1_500_000);
  const title = dec((html.match(/<title[^>]*>(.*?)<\/title>/is) || [,''])[1]).trim();
  const links = [];
  for (const m of html.matchAll(/<a\s[^>]*href=["']([^"'#]+)["'][^>]*>(.*?)<\/a>/gis)) {
    try { const u = new URL(dec(m[1]), r.url); if (/^https?:$/.test(u.protocol)) links.push({ url: u.href, text: dec(m[2].replace(/<[^>]+>/g, '')).trim() }); } catch {}
  }
  const text = dec(html.replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  return { url: r.url, title, text, links, html };
}

const norm = u => { try { const x = new URL(u); x.hash = ''; x.hostname = x.hostname.toLowerCase();
  for (const k of [...x.searchParams.keys()]) if (/^(utm_|fbclid|gclid|ref$|ref_)/i.test(k)) x.searchParams.delete(k);
  if (x.pathname.length > 1) x.pathname = x.pathname.replace(/\/+$/, ''); return x.href; } catch { return u; } };

const words = s => s.toLowerCase().split(/[^a-z0-9@.\-_]+/).filter(w => w.length > 2);

// Match: regex if given, else all `terms` present. Returns snippet or null.
function match(page, task) {
  const hay = page.text;
  if (task.regex) {
    const m = hay.match(new RegExp(task.regex, 'i'));
    if (!m) return null;
    return snippet(hay, m.index, m[0].length);
  }
  const low = hay.toLowerCase();
  const terms = task.terms;
  if (!terms.length || !terms.every(t => low.includes(t))) return null;
  return snippet(hay, low.indexOf(terms[0]), terms[0].length);
}
const snippet = (t, i, n) => (i > 120 ? '…' : '') + t.slice(Math.max(0, i - 120), i + n + 200) + '…';

function score(link, task) {
  const s = (link.text + ' ' + link.url).toLowerCase();
  return task.terms.reduce((a, t) => a + (s.includes(t) ? 1 : 0), 0);
}

export async function runTask(task, log, update, isCancelled, onPage = async () => {}) {
  const start = Date.now();
  const frontier = []; // {url, depth, pri}
  const seen = new Set(), seenContent = new Set();
  const core = task.query.replace(/\b(who|what|where|when|how|why|is|are|was|the|a|an|of|to|find|me|please|do|does)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  const queries = [...new Set([task.query, core, ...task.terms.map(t => `${core} ${t}`), `"${task.query}"`, ...task.terms.map(t => `"${t}"`)])].filter(Boolean);
  let pages = 0, nq = 0;
  const found = [];
  const limitHit = () => pages >= task.maxPages ? 'page limit' : Date.now() - start > task.maxSeconds * 1000 ? 'time limit' : null;
  const add = (url, depth, pri) => { const k = norm(url); if (!seen.has(k)) { seen.add(k); frontier.push({ url: k, depth, pri }); } };

  // Pop the best-scored frontier entry (linear scan; the frontier can hold thousands).
  const pop = () => { let bi = 0; for (let i = 1; i < frontier.length; i++) if (frontier[i].pri > frontier[bi].pri) bi = i;
    const it = frontier[bi]; frontier[bi] = frontier[frontier.length - 1]; frontier.pop(); return it; };
  const launch = it => ({ ...it, p: fetchPage(it.url).then(page => ({ page }), error => ({ error })) });
  let ahead = null; // next page already downloading while the viewer watches the current one

  while (true) {
    if (isCancelled()) return 'cancelled';
    const lim = limitHit(); if (lim) return found.length ? 'found' : 'gave_up: ' + lim;
    if (!ahead) {
      if (!frontier.length) {
        if (nq >= queries.length) return found.length ? 'found' : 'gave_up: exhausted';
        const q = queries[nq++]; log(`search: ${q}`);
        for (const r of await search(q)) add(r.url, 0, 100);
        update({ pages, queued: frontier.length });
        if (!frontier.length) continue;
      }
      ahead = launch(pop());
    }
    const { url, depth } = ahead, { page, error } = await ahead.p; ahead = null;
    if (error) { log(`fail ${url} (${error.message})`); continue; }
    if (!page) { log(`skip ${url}`); continue; }
    const fin = norm(page.url), sig = page.title + '|' + page.text.slice(0, 2000);
    if (seen.has(fin) && fin !== norm(url) || seenContent.has(sig)) { log(`dup ${url}`); continue; }
    seen.add(fin); seenContent.add(sig);
    pages++;
    const snip = match(page, task);
    let stop = false;
    if (snip) {
      found.push({ url: page.url, title: page.title, snippet: snip });
      log(`FOUND at ${page.url}`);
      update({ pages, queued: frontier.length, results: found });
      stop = task.stopOnFirst;
    } else log(`read ${page.url}`);
    if (!stop && depth < task.maxDepth) {
      const host = new URL(page.url).host;
      for (const l of page.links.slice(0, 300)) {
        const same = new URL(l.url).host === host, sc = score(l, task);
        if ((sc > 0 || same) && frontier.length < 4000) add(l.url, depth + 1, sc * 10 - depth * 3 + (same ? 1 : 0));
      }
    }
    if (!stop && frontier.length && pages < task.maxPages && !isCancelled()) ahead = launch(pop()); // overlap download with the viewer
    update({ pages, queued: frontier.length });
    await onPage(page);
    if (stop) return 'found';
  }
}
