import crypto from 'node:crypto';

const b64 = b => Buffer.from(b).toString('base64url');
export const docId = s => (String(s || '').match(/\/d\/([\w-]+)/) || String(s || '').match(/^([\w-]{20,})$/) || [])[1];

async function token(sa) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const c = b64(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/documents', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const sig = crypto.sign('RSA-SHA256', Buffer.from(h + '.' + c), sa.private_key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: h + '.' + c + '.' + sig }) });
  const j = await r.json(); if (!j.access_token) throw new Error('google auth: ' + (j.error_description || j.error));
  return j.access_token;
}

export async function appendToDoc(doc, spec, results, status) {
  const id = docId(doc); if (!id) throw new Error('invalid Google Doc link');
  if (!process.env.GOOGLE_SERVICE_ACCOUNT_JSON) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON not set');
  const sa = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const text = `\n=== ${spec.query} (${new Date().toISOString()}, ${status}) ===\n` +
    (results.length ? results.map(r => `${r.title || r.url}\n${r.url}\n${r.snippet}\n`).join('\n') : 'Nothing found.\n');
  const r = await fetch(`https://docs.googleapis.com/v1/documents/${id}:batchUpdate`, { method: 'POST',
    headers: { authorization: 'Bearer ' + await token(sa), 'content-type': 'application/json' },
    body: JSON.stringify({ requests: [{ insertText: { endOfSegmentLocation: {}, text } }] }) });
  if (!r.ok) throw new Error(`docs api ${r.status}: ${(await r.text()).slice(0, 200)}` + (r.status === 403 || r.status === 404 ? ` (share the doc with ${sa.client_email} as Editor)` : ''));
}
