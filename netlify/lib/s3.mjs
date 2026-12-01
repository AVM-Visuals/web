// Minimální klient pro Cloudflare R2 (S3 API, podpis AWS SigV4) bez závislostí.
// Proměnné prostředí: R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY
// (R2_ENDPOINT jen pro testy – jinak https://<účet>.r2.cloudflarestorage.com)
import crypto from 'node:crypto';

const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const encPath = (p) => p.split('/').map(enc).join('/');
const sha = (d) => crypto.createHash('sha256').update(d).digest('hex');
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();

export function cfg(env = process.env) {
  const endpoint = env.R2_ENDPOINT || `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
  return { endpoint: endpoint.replace(/\/$/, ''), bucket: env.R2_BUCKET, key: env.R2_ACCESS_KEY_ID, secret: env.R2_SECRET_ACCESS_KEY, region: env.R2_REGION || 'auto', service: 's3' };
}
const amzDate = (d) => d.toISOString().replace(/[:-]|\.\d{3}/g, '');

function signingKey(c, day) {
  return hmac(hmac(hmac(hmac('AWS4' + c.secret, day), c.region), c.service), 'aws4_request');
}
function canonQuery(q) {
  return Object.keys(q).sort().map((k) => `${enc(k)}=${enc(String(q[k]))}`).join('&');
}

// Předem podepsaná adresa (pro prohlížeč – nahrání PUT / stažení GET)
export function presign(c, method, objKey, expires = 3600, extraQuery = {}, now = new Date()) {
  const u = new URL(c.endpoint), host = u.host, t = amzDate(now), day = t.slice(0, 8);
  const scope = `${day}/${c.region}/${c.service}/aws4_request`;
  const path = c.bucket ? (objKey ? `/${c.bucket}/${encPath(objKey)}` : `/${c.bucket}`) : '/' + encPath(objKey);
  const q = { ...extraQuery, 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${c.key}/${scope}`, 'X-Amz-Date': t, 'X-Amz-Expires': String(expires), 'X-Amz-SignedHeaders': 'host' };
  const cq = canonQuery(q);
  const creq = [method, path, cq, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const sts = ['AWS4-HMAC-SHA256', t, scope, sha(creq)].join('\n');
  const sig = crypto.createHmac('sha256', signingKey(c, day)).update(sts).digest('hex');
  return `${c.endpoint}${path}?${cq}&X-Amz-Signature=${sig}`;
}

// Podepsaný požadavek ze serveru
export async function req(c, method, objKey, { query = {}, body, headers = {}, now = new Date() } = {}) {
  const u = new URL(c.endpoint), host = u.host, t = amzDate(now), day = t.slice(0, 8);
  const scope = `${day}/${c.region}/${c.service}/aws4_request`;
  const path = c.bucket ? (objKey ? `/${c.bucket}/${encPath(objKey)}` : `/${c.bucket}`) : '/' + encPath(objKey);
  const payload = body == null ? '' : body;
  const ph = sha(payload);
  const h = { ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])), host, 'x-amz-content-sha256': ph, 'x-amz-date': t };
  const names = Object.keys(h).sort();
  const cq = canonQuery(query);
  const creq = [method, path, cq, names.map((n) => `${n}:${h[n].trim()}\n`).join(''), names.join(';'), ph].join('\n');
  const sts = ['AWS4-HMAC-SHA256', t, scope, sha(creq)].join('\n');
  const sig = crypto.createHmac('sha256', signingKey(c, day)).update(sts).digest('hex');
  const auth = `AWS4-HMAC-SHA256 Credential=${c.key}/${scope}, SignedHeaders=${names.join(';')}, Signature=${sig}`;
  const send = { ...h, authorization: auth }; delete send.host;
  return fetch(`${c.endpoint}${path}${cq ? '?' + cq : ''}`, { method, headers: send, body: body == null ? undefined : body });
}

export async function getJSON(c, k) {
  const r = await req(c, 'GET', k);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`R2 GET ${k} ${r.status}`);
  return r.json();
}
export async function putJSON(c, k, v) {
  const r = await req(c, 'PUT', k, { body: JSON.stringify(v), headers: { 'content-type': 'application/json' } });
  if (!r.ok) throw new Error(`R2 PUT ${k} ${r.status} ${await r.text()}`);
}
export async function del(c, k) {
  const r = await req(c, 'DELETE', k);
  if (!r.ok && r.status !== 404) throw new Error(`R2 DELETE ${k} ${r.status}`);
}
const xmlEsc = (s) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[ch]));
const unXml = (s) => s.replace(/&(amp|lt|gt|quot|apos);/g, (m, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e]));
export async function list(c, prefix) {
  const out = []; let token;
  do {
    const query = { 'list-type': '2', prefix, 'max-keys': '1000' };
    if (token) query['continuation-token'] = token;
    const r = await req(c, 'GET', '', { query });
    if (!r.ok) throw new Error(`R2 LIST ${r.status}`);
    const x = await r.text();
    for (const m of x.matchAll(/<Contents>[\s\S]*?<Key>([\s\S]*?)<\/Key>[\s\S]*?<Size>(\d+)<\/Size>[\s\S]*?<\/Contents>/g)) out.push({ key: unXml(m[1]), size: +m[2] });
    token = /<IsTruncated>true<\/IsTruncated>/.test(x) ? unXml((x.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/) || [])[1] || '') : null;
  } while (token);
  return out;
}
export async function delMany(c, keys) {
  for (let i = 0; i < keys.length; i += 1000) {
    const part = keys.slice(i, i + 1000);
    const body = `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>${part.map((k) => `<Object><Key>${xmlEsc(k)}</Key></Object>`).join('')}</Delete>`;
    const md5 = crypto.createHash('md5').update(body).digest('base64');
    const r = await req(c, 'POST', '', { query: { delete: '' }, body, headers: { 'content-md5': md5, 'content-type': 'application/xml' } });
    if (!r.ok) throw new Error(`R2 DELETE many ${r.status} ${await r.text()}`);
  }
}
