// Jednoduchý CalDAV klient pro iCloud (sdílený Apple kalendář) – bez závislostí.
// Proměnné: APPLE_ID, APPLE_APP_PW (heslo pro aplikace z Apple ID), APPLE_CAL (název kalendáře), volitelně CALDAV_URL.
const env = () => ({
  u: process.env.APPLE_ID || '', p: process.env.APPLE_APP_PW || '',
  name: (process.env.APPLE_CAL || '').trim(), base: (process.env.CALDAV_URL || 'https://caldav.icloud.com').replace(/\/$/, ''),
});
export const enabled = () => { const e = env(); return !!(e.u && e.p && e.name); };
export const calName = () => env().name;

async function dav(method, url, body, headers = {}) {
  const e = env();
  const auth = 'Basic ' + Buffer.from(e.u + ':' + e.p).toString('base64');
  for (let i = 0; i < 4; i++) {
    const r = await fetch(url, { method, body, redirect: 'manual',
      headers: { Authorization: auth, 'Content-Type': 'application/xml; charset=utf-8', ...headers } });
    if ([301, 302, 307, 308].includes(r.status) && r.headers.get('location')) { url = new URL(r.headers.get('location'), url).href; continue; }
    if (r.status === 401) throw new Error('apple-auth');
    return { status: r.status, text: await r.text(), url, etag: r.headers.get('etag') };
  }
  throw new Error('apple-redirect');
}
const dec = (s) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#13;/g, '\r').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&');
const tag = (xml, name) => { const m = xml.match(new RegExp(`<(?:[\\w-]+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>`, 'i')); return m ? m[1] : ''; };
const responses = (xml) => xml.split(/<(?:[\w-]+:)?response\b[^>]*>/i).slice(1);

// najde adresu kalendáře podle názvu
export async function findCalendar() {
  const e = env();
  const p1 = await dav('PROPFIND', e.base + '/', '<d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>', { Depth: '0' });
  const principal = dec(tag(tag(p1.text, 'current-user-principal'), 'href')).trim();
  if (!principal) throw new Error('apple-principal');
  const pu = new URL(principal, p1.url).href;
  const p2 = await dav('PROPFIND', pu, '<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-home-set/></d:prop></d:propfind>', { Depth: '0' });
  const home = new URL(dec(tag(tag(p2.text, 'calendar-home-set'), 'href')).trim(), p2.url).href;
  const p3 = await dav('PROPFIND', home, '<d:propfind xmlns:d="DAV:"><d:prop><d:displayname/><d:resourcetype/></d:prop></d:propfind>', { Depth: '1' });
  const cals = responses(p3.text).filter((r) => /calendar\s*\/?>|:calendar[\s/>]/i.test(tag(r, 'resourcetype')))
    .map((r) => ({ name: dec(tag(r, 'displayname')).trim(), url: new URL(dec(tag(r, 'href')).trim(), p3.url).href }));
  const want = e.name.toLowerCase(), hit = cals.find((c) => c.name.toLowerCase() === want);
  if (!hit) { const er = new Error('apple-nocal'); er.cals = cals.map((c) => c.name); throw er; }
  return hit.url;
}

// ---- iCalendar ----
const unesc = (s) => s.replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');
const escI = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/([,;])/g, '\\$1');
const fold = (l) => { let o = ''; while (Buffer.byteLength(l) > 74) { let n = 74; while (Buffer.byteLength(l.slice(0, n)) > 74) n--; o += l.slice(0, n) + '\r\n '; l = l.slice(n); } return o + l; };
const pad = (n) => String(n).padStart(2, '0');
function pragueParts(ms) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Prague', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const o = {}; f.formatToParts(new Date(ms)).forEach((p) => { o[p.type] = p.value; });
  return { date: `${o.year}-${o.month}-${o.day}`, time: `${o.hour}:${o.minute}` };
}
function parseDt(prop) { // vrací {date, time|''}
  if (!prop) return null;
  const [k, v] = [prop.key, prop.val.trim()];
  let m = v.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m || /VALUE=DATE(?!-)/i.test(k)) { m = m || v.match(/^(\d{4})(\d{2})(\d{2})/); return { date: `${m[1]}-${m[2]}-${m[3]}`, time: '' }; }
  m = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (!m) return null;
  if (m[7]) return pragueParts(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
  return { date: `${m[1]}-${m[2]}-${m[3]}`, time: `${m[4]}:${m[5]}` }; // místní čas (TZID) – bereme jako pražský
}
export function parseEvents(ics) {
  const lines = ics.replace(/\r?\n[ \t]/g, '').split(/\r?\n/), out = [];
  let cur = null, depth = 0;
  for (const l of lines) {
    if (l === 'BEGIN:VEVENT') { cur = {}; depth = 0; continue; }
    if (!cur) continue;
    if (/^BEGIN:/.test(l)) { depth++; continue; }
    if (/^END:/.test(l) && depth) { depth--; continue; }
    if (l === 'END:VEVENT') { out.push(cur); cur = null; continue; }
    if (depth) continue;
    const i = l.indexOf(':'); if (i < 0) continue;
    const key = l.slice(0, i), name = key.split(';')[0].toUpperCase();
    if (!cur[name]) cur[name] = { key, val: l.slice(i + 1) };
  }
  return out.filter((v) => v.UID && v.DTSTART && !v['RECURRENCE-ID']).map((v) => {
    const s = parseDt(v.DTSTART), en = parseDt(v.DTEND);
    const lm = (v['LAST-MODIFIED'] || v.DTSTAMP || {}).val || '';
    const m = lm.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/);
    let to = en && en.time ? en.time : '';
    if (en && s && en.date !== s.date && s.time) to = '23:59';
    return { uid: v.UID.val.trim(), name: unesc((v.SUMMARY || {}).val || '').trim(), date: s ? s.date : '', from: s ? s.time : '', to,
      note: unesc((v.DESCRIPTION || {}).val || '').trim(), status: ((v.STATUS || {}).val || '').toUpperCase(),
      mod: m ? Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : 0 };
  }).filter((x) => x.date);
}
const VTZ = ['BEGIN:VTIMEZONE', 'TZID:Europe/Prague', 'BEGIN:DAYLIGHT', 'TZOFFSETFROM:+0100', 'TZOFFSETTO:+0200', 'TZNAME:CEST', 'DTSTART:19700329T020000', 'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU', 'END:DAYLIGHT',
  'BEGIN:STANDARD', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0100', 'TZNAME:CET', 'DTSTART:19701025T030000', 'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU', 'END:STANDARD', 'END:VTIMEZONE'];
export function buildIcs(x) {
  const d = x.date.replace(/-/g, ''), now = new Date(), st = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//AVM Atelier//Kalendar//CS', 'CALSCALE:GREGORIAN', ...VTZ, 'BEGIN:VEVENT', `UID:${x.uid}`, `DTSTAMP:${st}`, `LAST-MODIFIED:${st}`];
  if (x.from) {
    const t1 = x.from.replace(':', '').padStart(4, '0') + '00';
    let to = x.to && x.to > x.from ? x.to : `${pad(Math.min(23, +x.from.split(':')[0] + 1))}:${x.from.split(':')[1]}`;
    L.push(`DTSTART;TZID=Europe/Prague:${d}T${t1}`, `DTEND;TZID=Europe/Prague:${d}T${to.replace(':', '').padStart(4, '0')}00`);
  } else {
    const n = new Date(x.date + 'T12:00:00Z'); n.setUTCDate(n.getUTCDate() + 1);
    L.push(`DTSTART;VALUE=DATE:${d}`, `DTEND;VALUE=DATE:${n.getUTCFullYear()}${pad(n.getUTCMonth() + 1)}${pad(n.getUTCDate())}`);
  }
  L.push(`SUMMARY:${escI(x.summary)}`);
  if (x.desc) L.push(`DESCRIPTION:${escI(x.desc)}`);
  L.push(`STATUS:${x.st === 'c' ? 'TENTATIVE' : x.st === 'x' ? 'CANCELLED' : 'CONFIRMED'}`, 'END:VEVENT', 'END:VCALENDAR');
  return L.map(fold).join('\r\n') + '\r\n';
}

const ymd = (ms) => { const d = new Date(ms); return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T000000Z`; };
export async function fetchEvents(calUrl, fromMs, toMs) {
  const body = `<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${ymd(fromMs)}" end="${ymd(toMs)}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
  const r = await dav('REPORT', calUrl, body, { Depth: '1' });
  if (r.status === 404) throw new Error('apple-gone');
  if (r.status >= 400) throw new Error('apple-' + r.status);
  const out = [];
  for (const resp of responses(r.text)) {
    const data = dec(tag(resp, 'calendar-data')); if (!data) continue;
    const href = new URL(dec(tag(resp, 'href')).trim(), r.url).href;
    parseEvents(data).forEach((e) => out.push({ ...e, href }));
  }
  return out;
}
export async function putEvent(href, ics) {
  const r = await dav('PUT', href, ics, { 'Content-Type': 'text/calendar; charset=utf-8' });
  if (r.status >= 300) throw new Error('apple-put-' + r.status);
}
export async function deleteEvent(href) {
  const r = await dav('DELETE', href, undefined, {});
  if (r.status >= 300 && r.status !== 404) throw new Error('apple-del-' + r.status);
}
