// Klientská galerie „Moje fotky“ – jediný vstupní bod /api/galerie (POST {a: akce, ...}).
// Data i fotky jsou v Cloudflare R2 (viz netlify/lib/s3.mjs):
//   sys/index.json        – přehled galerií (pro správu a hledání přihlašovacího jména)
//   sys/team.json         – hesla týmu (jen hashe)
//   g/<id>/meta.json      – galerie (klient, heslo, výběr, poznámky, stav)
//   g/<id>/t/<soubor>     – malý náhled s vodoznakem
//   g/<id>/p/<soubor>     – velký náhled s vodoznakem
//   g/<id>/f/<soubor>     – hotová fotka v plném rozlišení
import * as S3 from '../lib/s3.mjs';
import { sign, verify, hashPw, checkPw, sameStr, rid } from '../lib/auth.mjs';
import { sendMail, sendMails, esc } from '../lib/mail.mjs';
import * as DAV from '../lib/caldav.mjs';

// Tým – kdo se smí přihlásit do správy galerií
const TEAM = [
  { email: 'koudelka@avm-visuals.cz', name: 'Adam', role: 'Správce', p: 'adam' },
  { email: 'atelier@avm-visuals.cz', name: 'Janča', role: 'Správa galerií' },
  { email: 'ploc@avm-visuals.cz', name: 'Michal', role: 'Nahrává fotky', p: 'michal' },
  { email: 'zajicek@avm-visuals.cz', name: 'Vašek', role: 'Nahrává fotky', p: 'vasek' },
];
const NOTIFY = (process.env.GALERIE_NOTIFY || 'atelier@avm-visuals.cz').split(',').map((s) => s.trim()).filter(Boolean);
const SITE = () => (process.env.URL || 'https://avm-visuals.cz').replace(/\/$/, '');
const DAY = 864e5;
// datum v Praze za n dní (YYYY-MM-DD)
const pragueDate = (n = 0) => { const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Prague' })); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const fail = (status, error) => json(status, { ok: false, error });
const str = (v, max = 200) => String(v ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, max);
const isMail = (e) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/.test(e);
const fname = (n) => {
  const s = String(n || '').split(/[\\/]/).pop().replace(/[\u0000-\u001F\u007F"]/g, '').trim().slice(0, 120);
  return s && s !== '.' && s !== '..' ? s : null;
};
const fmtDate = (t) => { const d = new Date(t); return `${d.getDate()}. ${d.getMonth() + 1}. ${d.getFullYear()}`; };
const kc = (n) => n.toLocaleString('cs-CZ') + ' Kč';
const fotek = (n) => `${n} ${n === 1 ? 'fotka' : n >= 2 && n <= 4 ? 'fotky' : 'fotek'}`;

const hits = new Map();
function tooMany(key, max, minutes) { const now = Date.now(); return (hits.get(key) || []).filter((t) => now - t < minutes * 60e3).length >= max; }
function limited(key, max, minutes) {
  const now = Date.now(), l = (hits.get(key) || []).filter((t) => now - t < minutes * 60e3);
  if (l.length >= max) return true;
  l.push(now); hits.set(key, l); return false;
}

// ---- data ----
const metaKey = (id) => `g/${id}/meta.json`;
async function loadIndex(c) { return (await S3.getJSON(c, 'sys/index.json')) || { g: [] }; }
// průběh (v4): 0 připravujeme, 1 záloha, 2 nafoceno a doplaceno, 3 odeslání náhledů, 4 výběr klienta, 5 finální edit, 6 odesláno klientovi
const phaseOf = (m) => {
  let p;
  if (typeof m.ph === 'number' && m.phv === 4) p = m.ph;
  else {
    let v3;
    if (typeof m.ph === 'number' && m.phv === 3) v3 = m.ph;
    else { const v2 = typeof m.ph === 'number' ? (m.phv === 2 ? m.ph : (m.ph >= 2 ? m.ph + 1 : m.ph)) : ({ dep: 1, paid: 3, wait: 4 })[m.pay] || 0; v3 = [-1, 0, 2, 1, 3, 5][v2]; }
    p = Math.max(0, v3 + 1);
  }
  if (p === 4 && m.phv === 4 && !m.phBy && !m.sent) p = 3; // dříve se po odeslání náhledů automaticky přeskočilo na Výběr
  const manual = typeof m.ph === 'number' && m.phv === 4 && m.phBy && (m.phAt || 0) >= Math.max(m.sharedAt || 0, m.sentAt || 0, m.deliveredAt || 0);
  if (m.done && !manual) p = 6; else if (!manual) { if (m.sent && p < 5) p = 5; else if (m.shared && p < 3) p = 3; }
  return p; };
const PARTNERS = ['adam', 'vasek', 'michal'];
const nopodOf = (v) => (Array.isArray(v) ? PARTNERS.filter((k) => v.includes(k)) : []);
const oneP = (v) => nopodOf(Array.isArray(v) ? v : [v]).filter((k) => k !== 'adam'); // Adam je investor – nefotí ani nenatáčí
// číslo zakázky AVM + rok focení (2 číslice) + pořadí v roce, např. AVM26001
const EMRE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const ccOf = (v, main) => [...new Set((Array.isArray(v) ? v : String(v || '').split(/[\s,;]+/)).map((x) => String(x).trim().toLowerCase()).filter((x) => EMRE.test(x) && x !== (main || '').toLowerCase()))].slice(0, 8);
const nextNo = (ix, date) => { const pre = 'AVM' + String(date || new Date().toISOString()).slice(2, 4);
  const max = ix.g.reduce((a, x) => (x.no && x.no.startsWith(pre) ? Math.max(a, parseInt(x.no.slice(5), 10) || 0) : a), 0);
  return pre + String(max + 1).padStart(3, '0'); };
const todayStr = () => new Date(Date.now() + 3600e3).toISOString().slice(0, 10);
const bumpPh = (m, v) => { const cur = phaseOf(m); if (v > cur) { m.ph = v; m.phv = 4; } };
function summary(m) {
  return { id: m.id, name: m.name, kind: m.kind, user: m.user, date: m.date || '', deadline: m.deadline || '', n: m.photos.length, st: status(m), sel: selCount(m),
    req: m.reqState === 'pending' ? reqCount(m) : 0, extra: extra(m), inv: (m.invoices || []).length, pay: m.pay || '', ph: phaseOf(m), total: m.total || 0, deliveredAt: m.deliveredAt || null, purgedAt: m.purgedAt || null, nopod: m.nopod || [], foto: oneP(m.foto), vid: oneP(m.vid), video: m.video || 0, cons: m.consent ? { st: m.consent.st, soc: m.consent.soc, web: m.consent.web, note: m.consent.note || '' } : { st: '' }, no: m.no || '', cc: m.cc || [], base: m.base || 0, note: m.note || '', gift: !!m.gift, fr: m.fr || '', fval: m.fval || 0, fpct: m.fpct || 0, xn: Math.max(0, selCount(m) - m.free), created: m.created, expires: m.expires || null, shared: !!m.shared, purged: !!m.purged };
}
async function saveMeta(c, m) {
  m.updated = Date.now();
  await S3.putJSON(c, metaKey(m.id), m);
  const ix = await loadIndex(c);
  ix.g = ix.g.filter((x) => x.id !== m.id); ix.g.push(summary(m));
  ix.g.sort((a, z) => (z.date || '').localeCompare(a.date || '') || z.created - a.created);
  await S3.putJSON(c, 'sys/index.json', ix);
}
const keys = (o) => Object.keys(o || {}).filter((k) => o[k]);
const selCount = (m) => keys(m.sel).length;
const reqCount = (m) => keys(m.req).length;
const extra = (m) => Math.max(0, selCount(m) - m.free) * m.price;
// 0 připravuje se, 1 čeká na výběr, 2 k finální úpravě, 3 hotové fotky odeslány
const status = (m) => (m.done ? 3 : m.sent ? 2 : m.shared ? 1 : 0);

// ---- podepsané adresy fotek ----
const url = (c, m, kind, n, exp = 4 * 3600, dl) =>
  S3.presign(c, 'GET', `g/${m.id}/${kind}/${n}`, exp, dl ? { 'response-content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(n)}` } : {});

function teamView(c, m) {
  return {
    ...summary(m), mail: m.mail, pass: m.pass, free: m.free, price: m.price, days: m.days, sharedAt: m.sharedAt || null, deliveredAt: m.deliveredAt || null,
    photos: m.purged ? m.photos.map((p) => ({ n: p.n })) : m.photos.map((p) => ({ n: p.n, w: p.w || 0, h: p.h || 0, t: url(c, m, 't', p.n), p: url(c, m, 'p', p.n) })),
    selList: keys(m.sel), by: m.by || {}, whos: m.whos || [], notes: m.notes || {}, reqList: m.reqState === 'pending' ? keys(m.req) : [], reqMsg: m.reqMsg || '',
    reqState: m.reqState || null, sentAt: m.sentAt || null, done: !!m.done,
    finals: (m.finals || []).map((n) => (m.finalsPurged ? { n } : { n, u: url(c, m, 'f', n, 4 * 3600, true), v: url(c, m, 'f', n, 4 * 3600), t: (m.fth || []).includes(n) ? url(c, m, 'ft', n, 4 * 3600) : '' })),
    invoices: (m.invoices || []).map((x) => ({ ...x, u: url(c, m, 'i', x.n, 3600, true), v: url(c, m, 'i', x.n, 3600) })),
  };
}
function clientView(c, m) {
  const sent = !!m.sent;
  return {
    name: m.name, kind: m.kind, free: m.free, price: m.price, expires: m.expires,
    photos: m.photos.map((p) => ({ n: p.n, w: p.w || 0, h: p.h || 0, t: url(c, m, 't', p.n, 12 * 3600), p: url(c, m, 'p', p.n, 12 * 3600) })),
    date: m.date || '', sel: m.sel || {}, notes: m.notes || {}, sent, req: m.reqState === 'pending' ? m.req : (m.draftReq || {}),
    reqState: m.reqState || null, done: !!m.done, by: m.by || {}, whos: m.whos || [],
    delivered: !!m.deliveredAt,
    finals: m.deliveredAt && !m.finalsPurged ? (m.finals || []).map((n) => ({ n, u: url(c, m, 'f', n, 6 * 3600, true), v: url(c, m, 'f', n, 6 * 3600), t: (m.fth || []).includes(n) ? url(c, m, 'ft', n, 6 * 3600) : '' })) : [],
  };
}

// ---- e-maily ----
async function notifyTeam(subject, lines, m) {
  const link = `${SITE()}/galerie/admin.html#g=${m.id}`;
  try {
    await sendMail({ to: NOTIFY, subject, sender: 'AVM Atelier - galerie', replyTo: m.mail || undefined,
      text: lines.join('\n') + `\n\nOtevřít ve správě galerií: ${link}`,
      html: lines.map((l) => `<p>${esc(l)}</p>`).join('') + `<p><a href="${link}" style="display:inline-block;background:#B78E2E;color:#fff;text-decoration:none;padding:10px 18px;border-radius:999px">Otevřít ve správě galerií</a></p>` });
  } catch (e) { console.error('mail team', e.message); }
}
function clientMsg(subject, lines, cta, to) {
  const link = `${SITE()}/galerie/`;
  return { to, subject, sender: 'AVM Atelier', replyTo: 'atelier@avm-visuals.cz',
    text: lines.join('\n') + (cta ? `\n\n${link}` : '') + '\n\nTým AVM Atelier',
    html: lines.map((l) => `<p>${esc(l)}</p>`).join('') + (cta ? `<p><a href="${link}" style="display:inline-block;background:#B78E2E;color:#fff;text-decoration:none;padding:10px 18px;border-radius:999px">Otevřít Moje fotky</a></p>` : '') + '<p>Tým AVM Atelier</p>' };
}
async function mailClient(m, subject, lines, cta = true, to = m.mail) {
  if (!to) return false;
  try { await sendMail(clientMsg(subject, lines, cta, to)); return true; } catch (e) { console.error('mail client', e.message); return false; }
}
const shootDate = (d) => (d ? d.split('-').reverse().map((x, i) => (i < 2 ? +x : x)).join('. ') : '');
function credLines(m) {
  return [`Dobrý den,`, `Vaše fotky ${m.date ? 'z focení ' + shootDate(m.date) + ' (' + m.kind + ')' : '(' + m.kind + ')'} jsou připravené k výběru.`, '',
    `Přihlašovací jméno: ${m.user}`, `Heslo: ${m.pass}`, '',
    'Srdíčkem označte fotky, které Vám upravíme. Ke každé můžete napsat poznámku, co na ní upravit. Pak nám výběr odešlete.',
    m.price ? `V ceně focení je ${fotek(m.free)}, každá další stojí ${kc(m.price)}.` : `V ceně focení je ${fotek(m.free)}.`,
    'Hotové fotky Vám pošleme do 14 dní od odeslání výběru.',
    `Galerie bude dostupná do ${fmtDate(m.expires)}.`];
}
async function mailCreds(m, testTok) {
  if (!m.mail) return false;
  const link = `${SITE()}/galerie/`, G = '#B78E2E';
  const row = (k, v, last) => `<div style="padding:12px 16px;text-align:center;${last ? '' : 'border-bottom:1px solid #eee3d3;'}"><div style="color:#857A6F;font-size:11.5px;letter-spacing:.1em;text-transform:uppercase;margin:0 0 4px">${k}</div><div style="font-size:18px;font-weight:700;color:#1E1A17;font-family:Menlo,Consolas,monospace;word-break:break-all;overflow-wrap:anywhere;-webkit-user-select:all;user-select:all">${esc(v)}</div></div>`;
  const html = `<div style="background:#F2ECE3;padding:16px 8px;font-family:Montserrat,Helvetica,Arial,sans-serif;color:#1E1A17">
<div style="max-width:560px;margin:0 auto;background:#FBF8F3;border:1px solid #e3d9c9;border-radius:16px;overflow:hidden">
<div style="padding:18px 20px;border-bottom:2px solid ${G}"><img src="${SITE()}/a/email_logo.png" width="170" alt="AVM Atelier" style="display:block;border:0;width:170px;max-width:60%;height:auto"></div>
<div style="padding:22px 20px 8px;font-size:15px;line-height:1.6;overflow-wrap:break-word">
<p style="margin:0 0 12px">Dobrý den,</p>
<p style="margin:0 0 18px">Vaše fotky ${m.date ? `z focení <b>${shootDate(m.date)}</b> (${esc(m.kind)})` : `(${esc(m.kind)})`} jsou připravené k výběru.</p>
<div style="background:#fff;border:1px solid #e3d9c9;border-radius:12px;margin:0 0 20px;overflow:hidden">${row('Přihlašovací jméno', m.user)}${row('Heslo', m.pass, true)}</div>
<p style="margin:0 0 22px;text-align:center"><a href="${link}#u=${encodeURIComponent(m.user)}&p=${encodeURIComponent(m.pass)}${testTok ? '&t=' + testTok : ''}" style="display:inline-block;background:${G};color:#fff;text-decoration:none;font-weight:600;padding:13px 26px;border-radius:999px;max-width:100%;box-sizing:border-box">Otevřít Moje fotky</a></p>
<p style="margin:0 0 10px">Srdíčkem označte fotky, které Vám upravíme. Ke každé můžete napsat poznámku, co na ní upravit. Pak nám výběr odešlete.</p>
<ul style="margin:0 0 16px;padding-left:20px;color:#4F453C">
<li>${m.price ? `V ceně focení je ${fotek(m.free)}, každá další stojí ${kc(m.price)}.` : `V ceně focení je ${fotek(m.free)}.`}</li>
<li>Hotové fotky Vám pošleme do 14 dní od odeslání výběru.</li>
<li>Galerie bude dostupná do <b>${fmtDate(m.expires)}</b>.</li></ul>
<p style="margin:0 0 4px">Těšíme se na Váš výběr,<br><b>Tým AVM Atelier</b></p>
</div>
<div style="padding:14px 20px 20px;font-size:12.5px;color:#857A6F;border-top:1px solid #eee3d3;margin-top:14px">AVM Atelier · Dělnická 15, Most · <a href="mailto:atelier@avm-visuals.cz" style="color:${G}">atelier@avm-visuals.cz</a> · <a href="https://avm-visuals.cz" style="color:${G}">avm-visuals.cz</a></div>
</div></div>`;
  try {
    await sendMail({ to: m.mail, subject: `Vaše fotky jsou připravené k výběru${m.date ? ' – focení ' + shootDate(m.date) : ''}`, sender: 'AVM Atelier', replyTo: 'atelier@avm-visuals.cz', full: true,
      text: credLines(m).join('\n') + '\n\nTěšíme se na Váš výběr,\nTým AVM Atelier\natelier@avm-visuals.cz · avm-visuals.cz', html });
    return true;
  } catch (e) { console.error('mail creds', e.message); return false; }
}

// ---- akce týmu ----
// ---- kalendář ateliéru (sys/cal.json) ----
const CAL = 'sys/cal.json';
const dOk = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : '');
const tOk = (v) => (/^\d{1,2}:\d{2}$/.test(v || '') ? v : '');
const num = (v) => Math.max(0, Math.min(10_000_000, Math.round(Number(v) || 0)));
function calItem(b, old = {}) {
  return {
    ...old,
    ty: ['fo', 'pr', 'ji'].includes(b.ty) ? b.ty : 'fo',
    st: ['c', 'r', 'x'].includes(b.st) ? b.st : 'r',
    name: str(b.name, 120), date: dOk(b.date), from: tOk(b.from), to: tOk(b.to),
    kind: str(b.kind, 80), phone: str(b.phone, 40), mail: str(b.mail, 120).toLowerCase(), who: str(b.who, 60),
    price: num(b.price), dep: num(b.dep), pay: [0, 1, 2].includes(Number(b.pay)) ? Number(b.pay) : 0,
    depAt: dOk(b.depAt), paidAt: dOk(b.paidAt), note: str(b.note, 1000), gal: str(b.gal, 40),
  };
}
// ---- Apple kalendář (obousměrně) ----
const PAYT = ['nezaplaceno', 'záloha zaplacena', 'uhrazeno'];
const kcz = (n) => n.toLocaleString('cs-CZ') + ' Kč';
const dcz = (d) => (d ? d.split('-').reverse().map((x, i) => (i < 2 ? +x : x)).join('. ') : '');
function appleSummary(x) {
  const ico = x.ty === 'pr' ? '🏠 Pronájem: ' : x.ty === 'ji' ? '' : '📷 ';
  const pay = x.price ? (x.pay === 2 ? ' · 🟢 uhrazeno' : x.pay === 1 ? ' · 🟡 záloha' : ' · 🔴 nezaplaceno') : '';
  return (x.st === 'c' ? '(chystané) ' : x.st === 'x' ? '(zrušeno) ' : '') + ico + x.name + (x.kind && x.ty !== 'ji' ? ' – ' + x.kind : '') + pay;
}
function appleDesc(x) {
  const L = [];
  if (x.kind) L.push('Typ: ' + x.kind);
  if (x.who) L.push('Fotí: ' + x.who);
  if (x.phone) L.push('Telefon: ' + x.phone);
  if (x.mail) L.push('E-mail: ' + x.mail);
  if (x.price) L.push('Cena: ' + kcz(x.price) + (x.dep ? ' · záloha ' + kcz(x.dep) : ''), 'Platba: ' + PAYT[x.pay] + (x.pay === 2 && x.paidAt ? ' (' + dcz(x.paidAt) + ')' : x.pay === 1 && x.depAt ? ' (' + dcz(x.depAt) + ')' : ''));
  if (x.note) L.push('', x.note);
  L.push('', 'Upravujte prosím ve správě galerií AVM – platby a údaje se tam ukládají.');
  return L.join('\n');
}
async function appleCal(c, k) { // adresa kalendáře (uložená v cal.json)
  if (k.apple && k.apple.url && k.apple.name === DAV.calName()) return k.apple.url;
  const url = await DAV.findCalendar(); k.apple = { url, name: DAV.calName() }; return url;
}
async function applePush(c, k, x) {
  const url = await appleCal(c, k);
  x.uid = x.uid || `${x.id}@avm-visuals.cz`;
  x.href = x.href || new URL(encodeURIComponent(x.id) + '.ics', url.endsWith('/') ? url : url + '/').href;
  await DAV.putEvent(x.href, DAV.buildIcs({ ...x, summary: appleSummary(x), desc: appleDesc(x) }));
  x.pushAt = Date.now(); x.own = true;
}
async function appleSync(c, k) { // stáhne změny z Apple kalendáře do cal.json
  const url = await appleCal(c, k), now = Date.now(), from = now - 120 * DAY, to = now + 420 * DAY;
  const ev = await DAV.fetchEvents(url, from, to), byUid = new Map(ev.map((e) => [e.uid, e]));
  const inRange = (d) => { const t = Date.parse(d + 'T12:00:00Z'); return t >= from && t <= to; };
  let ch = false;
  k.e = k.e.filter((x) => { if (x.uid && inRange(x.date) && !byUid.has(x.uid)) { ch = true; return false; } return true; }); // smazané v Apple
  const have = new Map(k.e.filter((x) => x.uid).map((x) => [x.uid, x]));
  for (const e of ev) {
    const x = have.get(e.uid);
    if (x) {
      if (e.mod && e.mod > (x.pushAt || 0) + 5000 && (x.date !== e.date || x.from !== e.from || x.to !== e.to || (!x.own && x.name !== e.name))) {
        x.date = e.date; x.from = e.from; x.to = e.to; if (!x.own) { x.name = e.name; x.note = e.note; } x.pushAt = e.mod; ch = true;
      }
      if (x.href !== e.href) { x.href = e.href; ch = true; }
    } else {
      k.e.push({ id: rid(10), uid: e.uid, href: e.href, src: 'apple', ty: /pron[aá]j/i.test(e.name) ? 'pr' : 'fo', st: e.status === 'TENTATIVE' ? 'c' : e.status === 'CANCELLED' ? 'x' : 'r',
        name: (/pron[aá]j/i.test(e.name) ? e.name.replace(/^\s*pron[aá]jem\s*[:–—-]?\s*/i, '') : e.name) || e.name || '(bez názvu)', date: e.date, from: e.from, to: e.to, kind: '', phone: '', mail: '', who: '', price: 0, dep: 0, pay: 0, depAt: '', paidAt: '', note: e.note, gal: '', at: now, by: 'Apple kalendář', pushAt: e.mod || now });
      ch = true;
    }
  }
  return ch;
}
const sortCal = (k) => k.e.sort((a, x) => (a.date + (a.from || '')).localeCompare(x.date + (x.from || '')));
const appleErr = (e) => (e && /^apple-/.test(e.message) ? { code: e.message, cals: e.cals } : { code: 'apple-net' });
const appleInfo = (err) => ({ on: DAV.enabled(), name: DAV.calName(), err: err || null });
const T = {
  async t_cal(c) {
    const k = (await S3.getJSON(c, CAL)) || { e: [] }; let err = null;
    if (DAV.enabled()) {
      const had = JSON.stringify(k.apple || null);
      try { if (await appleSync(c, k) || had !== JSON.stringify(k.apple || null)) { sortCal(k); await S3.putJSON(c, CAL, k); } }
      catch (e) { console.error('apple sync', e.message); err = appleErr(e); }
    }
    return { ok: true, e: k.e, apple: appleInfo(err) };
  },
  async t_cal_save(c, b, who) {
    const k = (await S3.getJSON(c, CAL)) || { e: [] }, d = b.e || {};
    if (!str(d.name) || !dOk(d.date)) return { ok: false, error: 'missing' };
    const i = d.id ? k.e.findIndex((x) => x.id === d.id) : -1;
    const nid = i >= 0 ? d.id : rid(10);
    let x;
    if (i >= 0) { x = k.e[i] = { ...calItem(d, k.e[i]), upd: Date.now(), updBy: who }; }
    else { x = { id: nid, ...calItem(d), at: Date.now(), by: who }; k.e.push(x); }
    let err = null;
    if (DAV.enabled()) { try { await applePush(c, k, x); } catch (e) { console.error('apple push', e.message); err = appleErr(e); } }
    sortCal(k); await S3.putJSON(c, CAL, k);
    return { ok: true, e: k.e, id: nid, apple: appleInfo(err) };
  },
  async t_cal_link(c, b) {
    const k = (await S3.getJSON(c, CAL)) || { e: [] }, x = k.e.find((y) => y.id === b.id);
    if (!x) return { ok: false }; x.gal = str(b.gal, 40); await S3.putJSON(c, CAL, k); return { ok: true, e: k.e };
  },
  async t_cal_del(c, b) {
    const k = (await S3.getJSON(c, CAL)) || { e: [] }, x = k.e.find((y) => y.id === b.id);
    let err = null;
    if (x && x.href && DAV.enabled()) { try { await DAV.deleteEvent(x.href); } catch (e) { console.error('apple del', e.message); err = appleErr(e); } }
    k.e = k.e.filter((y) => y.id !== b.id); await S3.putJSON(c, CAL, k); return { ok: true, e: k.e, apple: appleInfo(err) };
  },
  async t_list(c) {
    let ix = await loadIndex(c);
    const miss = ix.g.filter((x) => !x.no).sort((a, z) => (a.date || '').localeCompare(z.date || '') || a.created - z.created);
    if (miss.length) { // jednorázové doplnění čísel u starších zakázek (podle data focení)
      for (const x of miss) { const m = await S3.getJSON(c, metaKey(x.id)); if (!m || m.no) continue; m.no = nextNo(await loadIndex(c), m.date); await saveMeta(c, m); }
      ix = await loadIndex(c);
    }
    return { ok: true, g: ix.g };
  },
  async t_get(c, b) {
    const m = await S3.getJSON(c, metaKey(str(b.id, 40)));
    return m ? { ok: true, g: teamView(c, m) } : { ok: false, error: 'notfound' };
  },
  async t_create(c, b) {
    const name = str(b.name, 80), user = str(b.user, 60).toLowerCase(), pass = str(b.pass, 60), mail = str(b.mail, 120);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.date)) ? String(b.date) : '';
    const deadline = /^\d{4}-\d{2}-\d{2}$/.test(String(b.deadline)) ? String(b.deadline) : '';
    if (!name || !date || !/^[a-z0-9][a-z0-9._-]{2,59}$/.test(user) || pass.length < 6 || !isMail(mail)) return { ok: false, error: 'fields' };
    const ix = await loadIndex(c);
    if (ix.g.some((x) => x.user === user)) return { ok: false, error: 'user-taken' };
    const days = Math.min(365, Math.max(1, parseInt(b.days, 10) || 30)), now = Date.now();
    const m = { id: rid(10), no: nextNo(ix, date), name, user, pass, mail, date, deadline, kind: str(b.kind, 60) || 'Focení',
      free: Math.max(0, parseInt(b.free, 10) || 0), price: Math.max(0, parseInt(b.price, 10) || 0), days, total: Math.max(0, parseInt(b.total, 10) || 0),
      nopod: nopodOf(b.nopod), foto: date > todayStr() ? [] : oneP(b.foto), vid: date > todayStr() ? [] : oneP(b.vid), video: Math.max(0, parseInt(b.video, 10) || 0), gift: !!b.gift, base: Math.max(0, parseInt(b.base, 10) || 0), note: str(b.note, 1000), cc: ccOf(b.cc, mail), fr: ['soutez', 'dar'].includes(b.fr) ? b.fr : '', fval: Math.max(0, parseInt(b.fval, 10) || 0), fpct: Math.min(100, Math.max(0, parseInt(b.fpct, 10) || 0)), created: now, expires: null, photos: [], sel: {}, notes: {}, req: {}, finals: [] };
    await saveMeta(c, m);
    return { ok: true, id: m.id };
  },
  async t_update(c, b, who) {
    const m = await S3.getJSON(c, metaKey(str(b.id, 40)));
    if (!m) return { ok: false, error: 'notfound' };
    if (b.extend && m.shared) m.expires = Math.max(m.expires || 0, Date.now()) + Math.min(90, parseInt(b.extend, 10) || 7) * DAY;
    if (b.newPass) m.pass = str(b.newPass, 60);
    if (b.name !== undefined) { const v = str(b.name, 80); if (!v) return { ok: false, error: 'fields' }; m.name = v; }
    if (b.kind !== undefined) m.kind = str(b.kind, 60) || 'Focení';
    if (b.user !== undefined) { const u = str(b.user, 60).toLowerCase(); if (!/^[a-z0-9][a-z0-9._-]{2,59}$/.test(u)) return { ok: false, error: 'fields' };
      if (u !== m.user) { const ix = await loadIndex(c); if (ix.g.some((x) => x.user === u && x.id !== m.id)) return { ok: false, error: 'user-taken' }; m.user = u; } }
    if (b.pass !== undefined) { const v = str(b.pass, 60); if (v.length < 6) return { ok: false, error: 'fields' }; m.pass = v; }
    if (b.free !== undefined) m.free = Math.max(0, parseInt(b.free, 10) || 0);
    if (b.price !== undefined) m.price = Math.max(0, parseInt(b.price, 10) || 0);
    if (b.days !== undefined) m.days = Math.min(365, Math.max(1, parseInt(b.days, 10) || 30));
    if (b.nopod !== undefined) m.nopod = nopodOf(b.nopod);
    if (b.note !== undefined) m.note = str(b.note, 1000);
    if (b.base !== undefined) m.base = Math.max(0, parseInt(b.base, 10) || 0);
    if (b.cc !== undefined) m.cc = ccOf(b.cc, m.mail);
    if (b.no !== undefined && b.no !== m.no) { const v = str(b.no, 12).toUpperCase(); if (!/^AVM\d{5}$/.test(v)) return { ok: false, error: 'no' };
      if ((await loadIndex(c)).g.some((x) => x.no === v && x.id !== m.id)) return { ok: false, error: 'no-taken' }; m.no = v; }
    if (b.gift !== undefined) m.gift = !!b.gift;
    if (b.fr !== undefined) { m.fr = ['soutez', 'dar'].includes(b.fr) ? b.fr : ''; m.fval = m.fr ? Math.max(0, parseInt(b.fval, 10) || 0) : 0; m.fpct = m.fr ? Math.min(100, Math.max(0, parseInt(b.fpct, 10) || 0)) : 0; }
    if (b.foto !== undefined) m.foto = oneP(b.foto);
    if (b.vid !== undefined) m.vid = oneP(b.vid);
    if (m.date > todayStr()) { m.foto = []; m.vid = []; } // kdo fotil/natáčel se vyplňuje až po focení
    if (b.video !== undefined) m.video = Math.max(0, Math.min(10_000_000, parseInt(b.video, 10) || 0));
    if (b.deadline !== undefined) { const d = String(b.deadline); if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) return { ok: false, error: 'date' }; m.deadline = d; m.dl5 = m.dl0 = false; }
    if (b.date !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(String(b.date))) m.date = String(b.date);
    if (b.mail !== undefined) { const e = str(b.mail, 120); if (!isMail(e)) return { ok: false, error: 'mail' }; m.mail = e; }
    if (b.pay !== undefined && ['none', 'dep', 'paid', 'wait', ''].includes(b.pay)) { m.pay = b.pay; m.payAt = Date.now(); m.payBy = who; }
    if (b.ph !== undefined) { const v = parseInt(b.ph, 10); if (v >= 0 && v <= 6) { m.ph = v; m.phv = 4; m.phAt = Date.now(); m.phBy = who; } }
    if (b.total !== undefined) m.total = Math.max(0, Math.min(10_000_000, parseInt(b.total, 10) || 0));
    if (b.consent && typeof b.consent === 'object') { const k = b.consent; m.consent = { st: ['yes', 'no', ''].includes(k.st) ? k.st : '', soc: !!k.soc, web: !!k.web, note: str(k.note, 400), at: Date.now(), by: who }; }
    await saveMeta(c, m);
    return { ok: true, g: teamView(c, m) };
  },
  async t_upload(c, b) { // předem podepsané adresy pro nahrání
    const m = await S3.getJSON(c, metaKey(str(b.id, 40)));
    if (!m) return { ok: false, error: 'notfound' };
    const kinds = b.kind === 'f' ? ['f', 'ft'] : b.kind === 'ft' ? ['ft'] : b.kind === 'i' ? ['i'] : ['t', 'p'];
    const files = (Array.isArray(b.files) ? b.files : []).slice(0, 50).map(fname).filter(Boolean);
    return { ok: true, urls: files.map((n) => ({ n, ...Object.fromEntries(kinds.map((k) => [k, S3.presign(c, 'PUT', `g/${m.id}/${k}/${n}`, 1800)])) })) };
  },
  async t_add(c, b, who) { // zaregistrovat nahrané fotky
    const m = await S3.getJSON(c, metaKey(str(b.id, 40)));
    if (!m) return { ok: false, error: 'notfound' };
    const files = (Array.isArray(b.files) ? b.files : []).map(fname).filter(Boolean);
    if (b.kind === 'i') { const have = new Set((m.invoices || []).map((x) => x.n)); m.invoices = (m.invoices || []).filter((x) => !files.includes(x.n)).concat(files.map((n) => ({ n, at: Date.now(), by: who }))); }
    else if (b.kind === 'f') { m.finals = [...new Set([...(m.finals || []), ...files])].sort((a, z) => a.localeCompare(z, 'cs', { numeric: true }));
      const th = (Array.isArray(b.th) ? b.th : []).map(fname).filter((n) => files.includes(n)); m.fth = [...new Set([...(m.fth || []).filter((n) => !files.includes(n) || th.includes(n)), ...th])]; }
    else if (b.kind === 'ft') { m.fth = [...new Set([...(m.fth || []), ...files.filter((n) => (m.finals || []).includes(n))])]; }
    else {
      const have = new Set(m.photos.map((p) => p.n)), D = b.dims || {};
      files.forEach((n) => { if (!have.has(n)) m.photos.push({ n }); });
      m.photos.forEach((p) => { const d = D[p.n]; if (Array.isArray(d) && d[0] > 0 && d[1] > 0) { p.w = Math.round(d[0]); p.h = Math.round(d[1]); } });
      m.photos.sort((a, z) => a.n.localeCompare(z.n, 'cs', { numeric: true }));
    }
    await saveMeta(c, m);
    return { ok: true, g: teamView(c, m) };
  },
  async t_dims(c, b) { // doplnění rozměrů u starších fotek (pro mřížku u klienta)
    const m = await S3.getJSON(c, metaKey(str(b.id, 40))); if (!m) return { ok: false };
    const D = b.dims || {}; let ch = 0;
    m.photos.forEach((p) => { const d = D[p.n]; if (!p.w && Array.isArray(d) && d[0] > 0 && d[1] > 0) { p.w = Math.round(d[0]); p.h = Math.round(d[1]); ch++; } });
    if (ch) await saveMeta(c, m);
    return { ok: true, n: ch };
  },
  async t_remove(c, b) { // odebrat fotku / více fotek (náhled), hotovou fotku nebo fakturu
    const m = await S3.getJSON(c, metaKey(str(b.id, 40))), n = fname(b.n);
    if (m && Array.isArray(b.names) && b.kind === 'p') {
      const del = new Set(b.names.map(fname).filter(Boolean));
      m.photos = m.photos.filter((p) => !del.has(p.n)); for (const x of del) { delete m.sel[x]; delete (m.notes || {})[x]; }
      if (del.size) await S3.delMany(c, [...del].flatMap((x) => [`g/${m.id}/t/${x}`, `g/${m.id}/p/${x}`]));
      await saveMeta(c, m);
      return { ok: true, g: teamView(c, m) };
    }
    if (!m || !n) return { ok: false, error: 'notfound' };
    if (b.kind === 'i') { m.invoices = (m.invoices || []).filter((x) => x.n !== n); await S3.del(c, `g/${m.id}/i/${n}`); }
    else if (b.kind === 'f') { m.finals = (m.finals || []).filter((x) => x !== n); m.fth = (m.fth || []).filter((x) => x !== n); await S3.delMany(c, [`g/${m.id}/f/${n}`, `g/${m.id}/ft/${n}`]); }
    else { m.photos = m.photos.filter((p) => p.n !== n); delete m.sel[n]; delete (m.notes || {})[n]; await S3.delMany(c, [`g/${m.id}/t/${n}`, `g/${m.id}/p/${n}`]); }
    await saveMeta(c, m);
    return { ok: true, g: teamView(c, m) };
  },
  async t_testmail(c, b) { // zkušební e-mail s přístupem – galerii nezpřístupní
    const m = await S3.getJSON(c, metaKey(str(b.id, 40))), to = str(b.to, 120).toLowerCase();
    if (!m) return { ok: false, error: 'notfound' };
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) return { ok: false, error: 'mail' };
    const ok = await mailCreds({ ...m, mail: to, expires: m.expires || Date.now() + (m.days || 30) * DAY }, sign({ k: 'tl', id: m.id, exp: Date.now() + 14 * DAY }));
    return ok ? { ok: true } : { ok: false, error: 'smtp' };
  },
  async t_sendcreds(c, b) {
    const m = await S3.getJSON(c, metaKey(str(b.id, 40)));
    if (!m) return { ok: false, error: 'notfound' };
    if (!m.mail) return { ok: false, error: 'no-mail' };
    if (!m.photos.length) return { ok: false, error: 'no-photos' };
    if (!m.shared) { m.sharedAt = Date.now(); m.expires = m.sharedAt + m.days * DAY; }
    else if (m.expires < Date.now()) m.expires = Date.now() + 7 * DAY;
    const ok = await mailCreds(m);
    if (!ok) return { ok: false, error: 'smtp' };
    m.shared = true; bumpPh(m, 3); await saveMeta(c, m);
    return { ok: true, g: teamView(c, m) };
  },
  async t_decide(c, b) {
    const m = await S3.getJSON(c, metaKey(str(b.id, 40)));
    if (!m || m.reqState !== 'pending') return { ok: false, error: 'state' };
    const ok = !!b.approve, n = reqCount(m);
    for (const k of keys(m.req)) { if (ok) m.sel[k] = true; else delete m.notes[k]; }
    m.req = {}; m.reqState = ok ? 'approved' : 'rejected';
    if (ok && m.done) { m.deadline = pragueDate(14); m.dl5 = m.dl0 = false; m.done = false; if ((m.expires || 0) - Date.now() < 14 * DAY) m.expires = Date.now() + 14 * DAY; }
    await saveMeta(c, m);
    const buy = !!m.reqAfterDone;
    await mailClient(m, ok ? (buy ? 'Dokoupení fotek jsme potvrdili' : 'Doplnění k úpravě jsme schválili') : 'K Vaší žádosti o doplnění',
      ok ? ['Dobrý den,', buy ? `potvrzujeme dokoupení (${fotek(n)}). Jakmile budou fotky upravené, pošleme Vám e-mail a najdete je v galerii.` : `schválili jsme doplnění k úpravě (${fotek(n)}). Celkem teď upravujeme ${fotek(selCount(m))}.`, m.free < selCount(m) ? `Doplatek za fotky navíc: ${kc(extra(m))}.` : 'Vše je v ceně focení.']
         : ['Dobrý den,', 'žádost o doplnění fotek k úpravě jsme tentokrát nepotvrdili. Pokud máte dotaz, odpovězte prosím na tento e-mail.']);
    return { ok: true, g: teamView(c, m) };
  },
  async t_deliver(c, b) {
    const m = await S3.getJSON(c, metaKey(str(b.id, 40)));
    if (!m || !(m.finals || []).length) return { ok: false, error: 'no-finals' };
    m.done = true; m.ph = 6; m.phv = 4; m.deliveredAt = Date.now(); m.reqState = m.reqState === 'pending' ? m.reqState : null; m.reminded = false;
    if ((m.expires || 0) - Date.now() < 14 * DAY) m.expires = Date.now() + 14 * DAY; // aspoň 14 dní na stažení
    await saveMeta(c, m);
    // příjemci: klient + případně další e-maily (rodina apod.) – ti dostanou i heslo, protože ho nemají
    const EM = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
    const list = Array.isArray(b.to) ? [...new Set(b.to.map((x) => str(x, 120).toLowerCase()).filter((x) => EM.test(x)))].slice(0, 8) : (m.mail ? [m.mail] : []);
    const cc = list.filter((x) => x !== (m.mail || '').toLowerCase());
    m.cc = cc; await saveMeta(c, m);
    const subj = 'Vaše hotové fotky jsou připravené ke stažení';
    const body = (extra) => ['Dobrý den,', `${extra ? `fotky z focení ${m.name}` : 'Vaše upravené fotky'} (${fotek(m.finals.length)}) jsou hotové. Stáhnete si je v galerii Moje fotky v plném rozlišení.`,
      `Přihlašovací jméno: ${m.user}`, ...(extra ? [`Heslo: ${m.pass}`] : []), `Galerie je dostupná do ${fmtDate(m.expires)}. Stáhněte si prosím fotky do té doby.`,
      'Pokud byste si chtěli ještě některou fotku z focení dokoupit, označte ji v galerii plusem a pošlete nám žádost.'];
    const msgs = list.map((to) => clientMsg(subj, body(to !== (m.mail || '').toLowerCase()), true, to));
    let sent = [], failed = [];
    try { if (msgs.length) await sendMails(msgs); sent = list; } // vše jedním spojením
    catch (e) { // záloha: po jednom s pauzou
      console.error('mail batch', e.message);
      for (const mm of msgs) { try { await sendMail(mm); sent.push(mm.to); } catch (e2) { console.error('mail', mm.to, e2.message); failed.push(mm.to); } await new Promise((r) => setTimeout(r, 1200)); }
    }
    return { ok: true, mailed: sent.length > 0, sent, failed, g: teamView(c, m) };
  },
  async t_delete(c, b) { // smazat celou galerii – jen dokud nebyla odeslána klientovi
    const m = await S3.getJSON(c, metaKey(str(b.id, 40)));
    if (!m) return { ok: false, error: 'notfound' };
    if (m.shared) return { ok: false, error: 'shared' };
    const objs = await S3.list(c, `g/${m.id}/`);
    if (objs.length) await S3.delMany(c, objs.map((o) => o.key));
    const ix = await loadIndex(c); ix.g = ix.g.filter((x) => x.id !== m.id);
    await S3.putJSON(c, 'sys/index.json', ix);
    return { ok: true };
  },
  async t_purge(c, b) { // uvolnit místo: smazat fotky, evidence zůstává
    const m = await S3.getJSON(c, metaKey(str(b.id, 40)));
    if (!m) return { ok: false, error: 'notfound' };
    const what = b.finals ? ['t', 'p', 'f', 'ft'] : ['t', 'p'];
    const objs = (await S3.list(c, `g/${m.id}/`)).filter((o) => what.includes(o.key.split('/')[2]));
    if (objs.length) await S3.delMany(c, objs.map((o) => o.key));
    m.purged = true; m.purgedAt = Date.now(); if (b.finals) m.finalsPurged = true;
    m.expires = Math.min(m.expires || Date.now(), Date.now()); // klient už se nepřihlásí
    await saveMeta(c, m);
    return { ok: true, g: teamView(c, m) };
  },
  async t_preview(c, b) { // náhled galerie očima klienta (nic se neukládá)
    const m = await S3.getJSON(c, metaKey(str(b.id, 40)));
    if (!m) return { ok: false, err: 'missing' };
    if (m.purged) return { ok: false, err: 'purged' };
    return { ok: true, token: sign({ k: 'c', id: m.id, pv: 1, exp: Date.now() + 3 * 3600e3 }) };
  },
  async t_usage(c) {
    const objs = await S3.list(c, 'g/');
    const per = {}; let total = 0;
    for (const o of objs) { const id = o.key.split('/')[1]; per[id] = (per[id] || 0) + o.size; total += o.size; }
    return { ok: true, total, per, limit: 10 * 1024 ** 3 };
  },
  async t_team(c) {
    const t = (await S3.getJSON(c, 'sys/team.json')) || {};
    return { ok: true, team: TEAM.map((x) => ({ ...x, active: !!t[x.email] })) };
  },
};

// ---- akce klienta ----
const C = {
  async c_get(c, b, m) { return { ok: true, g: clientView(c, m) }; },
  async c_save(c, b, m) { // průběžné ukládání výběru (před odesláním) nebo rozpracované žádosti o doplnění
    const names = new Set(m.photos.map((p) => p.n));
    const pick = (o) => Object.fromEntries(Object.entries(o || {}).filter(([k, v]) => v && names.has(k)).map(([k]) => [k, true]));
    const notes = (o) => Object.fromEntries(Object.entries(o || {}).filter(([k, v]) => names.has(k) && str(v, 300)).map(([k, v]) => [k, str(v, 300)]));
    if (b.d && typeof b.d === 'object') { // změny po jednotlivých fotkách – víc lidí v jedné galerii si nepřepisuje výběr
      const d = b.d, ok = (k) => names.has(k), who = str(d.who, 40);
      m.by ||= {}; m._whosBefore = [...(m.whos || [])];
      if (who) { m.whos = [...new Set([...(m.whos || []), who])].slice(-12); }
      const mark = (k, v) => { if (v) { if (who) m.by[k] = [...new Set([...(m.by[k] || []), who])]; } else delete m.by[k]; };
      if (!m.sent) for (const [k, v] of Object.entries(d.sel || {})) { if (!ok(k)) continue; if (v) m.sel[k] = true; else delete m.sel[k]; mark(k, v); }
      else if (m.reqState !== 'pending') { m.draftReq ||= {}; for (const [k, v] of Object.entries(d.req || {})) { if (!ok(k) || m.sel[k]) continue; if (v) m.draftReq[k] = true; else { delete m.draftReq[k]; delete m.notes[k]; } mark(k, v); } }
      if (!m.sent || m.reqState !== 'pending') for (const [k, v] of Object.entries(d.note || {})) { if (!ok(k) || (m.sent && m.sel[k])) continue; const t = str(v, 300); if (t) m.notes[k] = t; else delete m.notes[k]; }
    }
    else if (!m.sent) { m.sel = pick(b.sel); m.notes = notes(b.notes); }
    else if (m.reqState !== 'pending') {
      m.draftReq = Object.fromEntries(Object.keys(pick(b.req)).filter((k) => !m.sel[k]).map((k) => [k, true]));
      const nn = notes(b.notes); for (const k of Object.keys(m.notes)) if (!m.sel[k] && !m.draftReq[k]) delete m.notes[k];
      for (const [k, v] of Object.entries(nn)) if (m.draftReq[k]) m.notes[k] = v;
      for (const k of Object.keys(m.draftReq)) if (!nn[k]) delete m.notes[k];
    }
    const newWho = b.d && str(b.d.who, 40) && !(m._whosBefore || []).includes(str(b.d.who, 40));
    if (b.d && !newWho && !Object.keys(b.d.sel || {}).length && !Object.keys(b.d.req || {}).length && !Object.keys(b.d.note || {}).length) {} else { delete m._whosBefore; await saveMeta(c, m); }
    delete m._whosBefore;
    return { ok: true, s: { sel: m.sel, notes: m.notes, req: m.sent ? (m.reqState === 'pending' ? m.req : (m.draftReq || {})) : {}, sent: !!m.sent, reqState: m.reqState || null, by: m.by || {}, whos: m.whos || [] } };
  },
  async c_submit(c, b, m) {
    if (m.sent) return { ok: false, error: 'sent' };
    await C.c_save(c, b, m);
    if (!selCount(m)) return { ok: false, error: 'empty' };
    m.sent = true; m.sentAt = Date.now(); m.shared = true; bumpPh(m, 5);
    m.deadline = pragueDate(14); m.dl5 = m.dl0 = false; // termín odevzdání hotových fotek: 14 dní od obdržení výběru
    await saveMeta(c, m);
    const nn = keys(m.notes).filter((k) => m.sel[k]).length;
    await notifyTeam(`Odeslaný výběr – ${m.name} (${fotek(selCount(m))})${extra(m) ? ' · doplatek ' + kc(extra(m)) : ''}`,
      [`${m.name} (${m.kind}) odeslali výběr k finální úpravě.`, `Vybráno: ${fotek(selCount(m))}, z toho ${nn} s poznámkou.`,
        m.price ? `Doplatek za fotky navíc: ${kc(extra(m))}.` : ''].filter(Boolean), m);
    return { ok: true, g: clientView(c, m) };
  },
  async c_request(c, b, m) {
    if (!m.sent || m.reqState === 'pending') return { ok: false, error: 'state' };
    await C.c_save(c, b, m);
    m.req = m.draftReq || {}; delete m.draftReq;
    if (!reqCount(m)) return { ok: false, error: 'empty' };
    m.reqState = 'pending'; m.reqMsg = str(b.msg, 400); m.reqAfterDone = !!m.done;
    await saveMeta(c, m);
    const add = (Math.max(0, selCount(m) + reqCount(m) - m.free) - Math.max(0, selCount(m) - m.free)) * m.price;
    await notifyTeam(`${m.done ? 'Dokoupení fotek' : 'Žádost o doplnění'} – ${m.name} (${fotek(reqCount(m))})${add ? ' · doplatek ' + kc(add) : ''}`,
      [`${m.name} (${m.kind}) ${m.done ? 'si chtějí dokoupit' : 'žádají o doplnění'} ${fotek(reqCount(m))} k úpravě.`, add ? `Doplatek za doplnění: ${kc(add)}.` : 'Doplnění je v ceně focení.',
        m.reqMsg ? `Zpráva od klienta: „${m.reqMsg}“` : '', 'Žádost schválíte nebo zamítnete ve správě galerií.'].filter(Boolean), m);
    return { ok: true, g: clientView(c, m) };
  },
};

export default async (req, context) => {
  if (req.method !== 'POST') return fail(405, 'method');
  let b; try { b = await req.json(); } catch { return fail(400, 'json'); }
  const a = String(b.a || ''), ip = context?.ip || req.headers.get('x-nf-client-connection-ip') || 'x';
  let c; try { c = S3.cfg(); if (!c.key || !c.secret || !c.bucket) throw 0; } catch { return fail(503, 'not-configured'); }
  try {
    // --- přihlášení klienta ---
    if (a === 'c_login') {
      // počítají se jen špatná hesla – celá rodina na jedné Wi-Fi se může přihlašovat opakovaně
      if (tooMany('cf' + ip, 15, 15)) return fail(429, 'rate');
      const user = str(b.user, 60).toLowerCase(), ix = await loadIndex(c), hit = ix.g.find((x) => x.user === user);
      const m = hit && (await S3.getJSON(c, metaKey(hit.id)));
      if (!m || !sameStr(str(b.pass, 60), m.pass)) { limited('cf' + ip, 1e6, 15); return fail(401, 'login'); }
      const tl = b.test ? verify(String(b.test)) : null;
      if (tl && tl.k === 'tl' && tl.id === m.id && !m.purged) // zkušební přístup z testovacího e-mailu – jen náhled, nic se neukládá
        return json(200, { ok: true, test: true, token: sign({ k: 'c', id: m.id, pv: 1, exp: Date.now() + 12 * 3600e3 }) });
      if (!m.shared || !m.expires || m.expires < Date.now() || m.purged) return fail(403, 'closed');
      return json(200, { ok: true, token: sign({ k: 'c', id: m.id, exp: Date.now() + 12 * 3600e3 }) });
    }
    // --- přihlášení týmu ---
    if (a === 't_login') {
      if (limited('t' + ip, 8, 15)) return fail(429, 'rate');
      const email = str(b.email, 120).toLowerCase(), member = TEAM.find((x) => x.email === email);
      const t = (await S3.getJSON(c, 'sys/team.json')) || {};
      const raw = String(b.pass || '').slice(0, 200);
      if (!member || !t[email] || !(checkPw(raw, t[email]) || checkPw(raw.trim(), t[email]))) return fail(401, 'login');
      const exp = Date.now() + (b.keep ? 365 * DAY : 12 * 3600e3);
      return json(200, { ok: true, token: sign({ k: 't', e: email, v: t[email].salt.slice(0, 8), exp }), name: member.name, email, role: member.role });
    }
    if (a === 't_reset') { // odkaz na nastavení hesla e-mailem
      if (limited('r' + ip, 5, 30)) return fail(429, 'rate');
      const email = str(b.email, 120).toLowerCase(), member = TEAM.find((x) => x.email === email);
      if (member) {
        const t = (await S3.getJSON(c, 'sys/team.json')) || {};
        const token = sign({ k: 'pw', e: email, v: t[email]?.salt?.slice(0, 8) || '-', exp: Date.now() + 2 * 3600e3 });
        const link = `${SITE()}/galerie/admin.html#heslo=${token}`;
        await sendMail({ to: email, subject: 'Nastavení hesla – správa galerií AVM Atelier', sender: 'AVM Atelier - galerie',
          text: `Dobrý den,\n\nheslo ke správě galerií nastavíte na tomto odkazu (platí 2 hodiny):\n${link}\n\nPokud jste o to nežádali, e-mail ignorujte.`,
          html: `<p>Dobrý den,</p><p>heslo ke správě galerií nastavíte na tomto odkazu. Platí 2 hodiny.</p><p><a href="${link}" style="display:inline-block;background:#B78E2E;color:#fff;text-decoration:none;padding:10px 18px;border-radius:999px">Nastavit heslo</a></p><p style="color:#999">Pokud jste o to nežádali, e-mail ignorujte.</p>` });
      }
      return json(200, { ok: true });
    }
    if (a === 't_setpw') {
      const tk = verify(b.token);
      const pw = String(b.pass || '');
      if (!tk || tk.k !== 'pw' || !TEAM.some((x) => x.email === tk.e)) return fail(401, 'token');
      if (pw.length < 8 || pw.length > 200) return fail(400, 'weak');
      const t = (await S3.getJSON(c, 'sys/team.json')) || {};
      if ((t[tk.e]?.salt?.slice(0, 8) || '-') !== tk.v) return fail(401, 'used');
      t[tk.e] = hashPw(pw); await S3.putJSON(c, 'sys/team.json', t);
      const m = TEAM.find((x) => x.email === tk.e);
      return json(200, { ok: true, token: sign({ k: 't', e: tk.e, v: t[tk.e].salt.slice(0, 8), exp: Date.now() + 365 * DAY }), name: m.name, email: tk.e, role: m.role });
    }
    const tk = verify((req.headers.get('authorization') || '').replace(/^Bearer\s+/i, ''));
    if (!tk) return fail(401, 'auth');
    if (a.startsWith('t_') && T[a]) {
      if (tk.k !== 't') return fail(401, 'auth');
      const t = (await S3.getJSON(c, 'sys/team.json')) || {};
      if (!t[tk.e] || t[tk.e].salt.slice(0, 8) !== tk.v) return fail(401, 'auth');
      return json(200, await T[a](c, b, tk.e));
    }
    if (a.startsWith('c_') && C[a]) {
      if (tk.k !== 'c') return fail(401, 'auth');
      const m = await S3.getJSON(c, metaKey(tk.id));
      if (tk.pv) { // náhled pro tým: jen čtení, nic se neukládá ani neodesílá
        if (!m || m.purged) return fail(401, 'auth');
        if (a !== 'c_get') return json(200, { ok: true, preview: true });
        if (!m.expires) m.expires = Date.now() + (m.days || 30) * DAY;
        return json(200, { ok: true, preview: true, g: clientView(c, m) });
      }
      if (!m || !m.shared || !m.expires || m.expires < Date.now() || m.purged) return fail(401, 'auth');
      return json(200, await C[a](c, b, m));
    }
    return fail(400, 'action');
  } catch (e) {
    console.error('galerie', a, e && e.message);
    return fail(500, 'server');
  }
};

export const config = { path: '/api/galerie' };
