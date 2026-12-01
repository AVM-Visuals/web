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
  return new Response(`ok ${sent}`);
};

export const config = { schedule: '0 8 * * *' };
