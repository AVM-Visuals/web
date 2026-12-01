// Každý den: klientům, kterým za pár dní končí přístup do galerie, pošle jednu připomínku.
// Nic se nemaže – fotky promazává tým ručně ve správě galerií, když dochází místo.
import * as S3 from '../lib/s3.mjs';
import { sendMail } from '../lib/mail.mjs';

const DAY = 864e5;
const fmtDate = (t) => { const d = new Date(t); return `${d.getDate()}. ${d.getMonth() + 1}. ${d.getFullYear()}`; };

export default async () => {
  const c = S3.cfg();
  if (!c.key || !c.secret || !c.bucket) return new Response('not configured');
  const ix = (await S3.getJSON(c, 'sys/index.json')) || { g: [] }, now = Date.now();
  let sent = 0;
  for (const s of ix.g) {
    if (!s.shared || s.purged || !s.expires || s.expires < now || s.expires - now > 5 * DAY) continue;
    const key = `g/${s.id}/meta.json`, m = await S3.getJSON(c, key);
    if (!m || m.reminded || !m.mail) continue;
    const link = (process.env.URL || 'https://avm-visuals.cz') + '/galerie/';
    const lines = m.deliveredAt
      ? ['Dobrý den,', `připomínáme, že přístup do Vaší galerie Moje fotky končí ${fmtDate(m.expires)}.`,
         'Pokud jste si ještě nestáhli hotové fotky, stáhněte si je prosím do té doby.',
         'A kdybyste si chtěli některou další fotku z focení dokoupit, označte ji v galerii plusem a pošlete nám žádost.']
      : ['Dobrý den,', `připomínáme, že přístup do Vaší galerie Moje fotky končí ${fmtDate(m.expires)}.`,
         m.sent ? 'Vybrané fotky pro Vás upravujeme. Pokud byste si chtěli ještě některou přidat, označte ji v galerii plusem.'
                : 'Zatím jste nám neposlali výběr fotek k úpravě. Vyberte je prosím srdíčkem a odešlete do té doby.'];
    try {
      await sendMail({ to: m.mail, subject: 'Přístup do galerie brzy končí', sender: 'AVM Atelier', replyTo: 'atelier@avm-visuals.cz',
        text: lines.join('\n') + `\n\n${link}\nPřihlašovací jméno: ${m.user}\n\nTým AVM Atelier`,
        html: lines.map((l) => `<p>${l}</p>`).join('') + `<p><a href="${link}" style="display:inline-block;background:#B78E2E;color:#fff;text-decoration:none;padding:10px 18px;border-radius:999px">Otevřít Moje fotky</a></p><p>Přihlašovací jméno: ${m.user}</p><p>Tým AVM Atelier</p>` });
      m.reminded = true; await S3.putJSON(c, key, m); sent++;
    } catch (e) { console.error('připomínka', s.id, e.message); }
  }
  // Hlídání termínu odevzdání hotových fotek – upozornění týmu 5 dní před termínem a v den termínu
  const TEAM_DL = (process.env.GALERIE_DEADLINE_TO || 'atelier@avm-visuals.cz,ploc@avm-visuals.cz,zajicek@avm-visuals.cz').split(',').map((x) => x.trim()).filter(Boolean);
  const today = new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Prague' })); today.setHours(0, 0, 0, 0);
  let warned = 0;
  for (const s of ix.g) {
    if (!s.deadline || s.st === 3 || s.purged) continue;
    const [y, mo, d] = s.deadline.split('-').map(Number), left = Math.round((new Date(y, mo - 1, d) - today) / DAY);
    if (left > 5) continue;
    const key = `g/${s.id}/meta.json`, m = await S3.getJSON(c, key);
    if (!m || m.done) continue;
    const flag = left <= 0 ? 'dl0' : 'dl5';
    if (m[flag] || (flag === 'dl5' && m.dl0)) continue;
    const link = (process.env.URL || 'https://avm-visuals.cz') + '/galerie/admin.html#g=' + m.id;
    const when = left < 0 ? `termín byl ${fmtDate(new Date(y, mo - 1, d))} – je ${-left} ${-left === 1 ? 'den' : 'dní'} po termínu` : left === 0 ? 'termín je dnes' : `termín je ${fmtDate(new Date(y, mo - 1, d))} (za ${left} ${left === 1 ? 'den' : left <= 4 ? 'dny' : 'dní'})`;
    const state = m.sent ? `Klient vybral ${Object.keys(m.sel || {}).length} fotek.` : 'Klient zatím neposlal výběr.';
    try {
      await sendMail({ to: TEAM_DL, subject: `Termín odevzdání – ${m.name}: ${left < 0 ? 'po termínu' : left === 0 ? 'dnes' : 'za ' + left + (left === 1 ? ' den' : left <= 4 ? ' dny' : ' dní')}`, sender: 'AVM Atelier - galerie',
        text: `${m.name} (${m.kind}, focení ${m.date ? fmtDate(new Date(m.date)) : '?'}): ${when}.\n${state}\n\n${link}`,
        html: `<p><b>${m.name}</b> (${m.kind}, focení ${m.date ? fmtDate(new Date(m.date)) : '?'}): ${when}.</p><p>${state}</p><p><a href="${link}" style="display:inline-block;background:#B78E2E;color:#fff;text-decoration:none;padding:10px 18px;border-radius:999px">Otevřít ve správě galerií</a></p>` });
      m[flag] = true; await S3.putJSON(c, key, m); warned++;
    } catch (e) { console.error('termín', s.id, e.message); }
  }
  return new Response(`ok ${sent} / ${warned}`);
};

export const config = { schedule: '0 8 * * *' };
