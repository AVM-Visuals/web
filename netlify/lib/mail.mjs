// Odesílání e-mailů přes schránku u Forpsi (SMTP_USER / SMTP_PASS), bez závislostí.
import tls from 'node:tls';
import net from 'node:net';

function smtpSend({ host, port, secure, user, pass, from, to, raw, msgs }) {
  msgs = msgs || [{ to, raw }];
  return new Promise((resolve, reject) => {
    const sock = secure ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
    sock.setEncoding('utf8'); sock.setTimeout(15000, () => { sock.destroy(); reject(new Error('timeout')); });
    let buf = '', step = 0;
    const b64 = (x) => Buffer.from(x, 'utf8').toString('base64');
    const steps = [
      [220, () => `EHLO avm-visuals.cz`], [250, () => `AUTH LOGIN`], [334, () => b64(user)], [334, () => b64(pass)],
      ...msgs.flatMap((mm, i) => [[i ? 250 : 235, () => `MAIL FROM:<${from}>`], ...mm.to.map((a) => [250, () => `RCPT TO:<${a}>`]), [250, () => `DATA`],
        [354, () => mm.raw.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..') + '\r\n.']]), [250, () => `QUIT`],
    ];
    sock.on('data', (d) => {
      buf += d; let m;
      while ((m = buf.match(/^(\d{3})([ -])[^\r\n]*\r?\n/))) {
        buf = buf.slice(m[0].length);
        if (m[2] === '-') continue;
        const code = +m[1];
        if (step >= steps.length) { sock.end(); return resolve(); }
        const [want, cmd] = steps[step];
        if (code !== want) { sock.destroy(); return reject(new Error(`SMTP ${code} at step ${step}`)); }
        step++; sock.write(cmd() + '\r\n');
      }
    });
    sock.on('error', reject);
    sock.on('end', () => (step >= steps.length ? resolve() : reject(new Error('closed'))));
  });
}
const encH = (s) => /[^\x20-\x7e]/.test(s) ? `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=` : s;
const wrap64 = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// html: obsah těla (odstavce), text: prostá verze
function build({ to, subject, text, html, replyTo, sender = 'AVM Atelier', full = false }) {
  const { SMTP_USER } = process.env;
  const rcpt = (Array.isArray(to) ? to : [to]).map((a) => String(a).replace(/[\r\n<>]/g, '')).filter(Boolean);
  const port = Number(process.env.SMTP_PORT || 465), bnd = 'avm' + Date.now().toString(36);
  const body = full ? html : `<div style="font:15px/1.6 Arial,sans-serif;color:#1e1a17;max-width:560px">${html}<p style="margin-top:28px;font-size:12px;color:#999">AVM Atelier · Dělnická 15, Most · avm-visuals.cz</p></div>`;
  const raw = [
    `From: ${encH(sender)} <${SMTP_USER}>`, `To: ${rcpt.map((a) => `<${a}>`).join(', ')}`,
    ...(replyTo ? [`Reply-To: <${String(replyTo).replace(/[\r\n<>]/g, '')}>`] : []),
    `Subject: ${encH(subject)}`, `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${bnd}.${Math.random().toString(36).slice(2)}@avm-visuals.cz>`, 'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${bnd}"`, '',
    `--${bnd}`, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', wrap64(text),
    `--${bnd}`, 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '', wrap64(body),
    `--${bnd}--`, '',
  ].join('\r\n');
  return { to: rcpt, raw };
}
const smtpOpts = () => { const port = Number(process.env.SMTP_PORT || 465);
  return { host: process.env.SMTP_HOST || 'smtp.forpsi.com', port, secure: process.env.SMTP_SECURE !== 'false' && port !== 2525, user: process.env.SMTP_USER, pass: process.env.SMTP_PASS, from: process.env.SMTP_USER }; };

export async function sendMail(o) {
  const { SMTP_USER, SMTP_PASS } = process.env;
  if (!SMTP_USER || !SMTP_PASS) throw new Error('smtp-not-configured');
  if (process.env.MAIL_DRYRUN) { (globalThis.__mails ||= []).push({ to: o.to, subject: o.subject, text: o.text, html: o.html }); return; }
  const mm = build(o);
  await smtpSend({ ...smtpOpts(), to: mm.to, raw: mm.raw });
}

// víc e-mailů najednou v jednom SMTP spojení (Forpsi nemá rádo rychlá opakovaná přihlášení)
export async function sendMails(list) {
  const { SMTP_USER, SMTP_PASS } = process.env;
  if (!SMTP_USER || !SMTP_PASS) throw new Error('smtp-not-configured');
  if (process.env.MAIL_DRYRUN) { for (const o of list) (globalThis.__mails ||= []).push({ to: o.to, subject: o.subject, text: o.text, html: o.html }); return; }
  await smtpSend({ ...smtpOpts(), msgs: list.map(build) });
}
