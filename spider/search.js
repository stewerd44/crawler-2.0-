// Free search providers (no API keys). Each returns [{title,url}].
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/124 Safari/537.36';
const dec = s => s.replace(/&amp;/g,'&').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>');
const strip = s => dec(s.replace(/<[^>]+>/g,'')).trim();

async function get(url, ms = 6000) {
  const r = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'en' }, signal: AbortSignal.timeout(ms) });
  return { status: r.status, text: await r.text() };
}

async function bing(q) {
  const { text } = await get('https://www.bing.com/search?setlang=en-US&cc=US&mkt=en-US&q=' + encodeURIComponent(q));
  const out = [];
  for (const block of text.split('class="b_algo"').slice(1)) {
    const m = block.match(/<h2[^>]*><a[^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/s);
    if (!m) continue;
    let url = dec(m[1]);
    const u = url.match(/[?&]u=a1([^&]+)/);
    if (u) { try { url = Buffer.from(u[1], 'base64url').toString(); } catch { continue; } }
    if (/^https?:/.test(url)) out.push({ title: strip(m[2]), url });
  }
  return out;
}

async function ddg(q) {
  const { status, text } = await get('https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q));
  if (status !== 200) return [];
  const out = [];
  for (const m of text.matchAll(/class="result__a"[^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/gs)) {
    let url = dec(m[1]);
    const u = url.match(/uddg=([^&]+)/);
    if (u) url = decodeURIComponent(u[1]);
    if (/^https?:/.test(url)) out.push({ title: strip(m[2]), url });
  }
  return out;
}

async function wikipedia(q) {
  const { text } = await get('https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=5&srsearch=' + encodeURIComponent(q));
  return (JSON.parse(text).query?.search || []).map(r => ({ title: r.title, url: 'https://en.wikipedia.org/wiki/' + encodeURIComponent(r.title.replace(/ /g,'_')) }));
}

async function hn(q) {
  const j = JSON.parse((await get('https://hn.algolia.com/api/v1/search?hitsPerPage=8&query=' + encodeURIComponent(q))).text);
  return j.hits.map(h => ({ title: h.title || h.story_title || 'HN', url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}` }));
}
async function github(q) {
  const j = JSON.parse((await get('https://api.github.com/search/repositories?per_page=6&q=' + encodeURIComponent(q))).text);
  return (j.items || []).map(r => ({ title: r.full_name, url: r.html_url }));
}
async function stack(q) {
  const j = JSON.parse((await get('https://api.stackexchange.com/2.3/search/advanced?pagesize=6&site=stackoverflow&q=' + encodeURIComponent(q))).text);
  return (j.items || []).map(r => ({ title: dec(r.title), url: r.link }));
}

// Order matters: structured free APIs first (reliable), scraped engines after (often blocked/noisy from datacenter IPs).
export async function search(q) {
  // Run every provider at once; keep the listed order so the reliable APIs still rank first.
  const results = await Promise.allSettled([wikipedia, hn, stack, github, bing, ddg].map(p => p(q)));
  const seen = new Set(), out = [];
  for (const r of results) if (r.status === 'fulfilled') for (const x of r.value) if (!seen.has(x.url)) { seen.add(x.url); out.push(x); }
  return out;
}
