// Podepsané přihlašovací tokeny (HMAC s GALERIE_SECRET) a hashování hesel týmu.
import crypto from 'node:crypto';

const b64u = (b) => Buffer.from(b).toString('base64url');
const secret = () => {
  const s = process.env.GALERIE_SECRET;
  if (!s || s.length < 20) throw new Error('GALERIE_SECRET missing');
  return s;
};
export function sign(payload) {
  const p = b64u(JSON.stringify(payload));
  return p + '.' + crypto.createHmac('sha256', secret()).update(p).digest('base64url');
}
export function verify(token) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const [p, s] = token.split('.');
  const want = crypto.createHmac('sha256', secret()).update(p).digest();
  let got; try { got = Buffer.from(s, 'base64url'); } catch { return null; }
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  let data; try { data = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')); } catch { return null; }
  if (!data.exp || data.exp < Date.now()) return null;
  return data;
}
export function hashPw(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(String(pw), salt, 32).toString('hex') };
}
export function checkPw(pw, rec) {
  if (!rec || !rec.salt || !rec.hash) return false;
  const a = crypto.scryptSync(String(pw), rec.salt, 32), b = Buffer.from(rec.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
export function sameStr(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}
export const rid = (n = 9) => crypto.randomBytes(n).toString('base64url').replace(/[-_]/g, '').slice(0, n + 3).toLowerCase();
