// Každou noc smaže galerie, kterým vypršela platnost (fotky i data).
import * as S3 from '../lib/s3.mjs';

export default async () => {
  const c = S3.cfg();
  if (!c.key || !c.secret || !c.bucket) return new Response('not configured');
  const ix = (await S3.getJSON(c, 'sys/index.json')) || { g: [] };
  const now = Date.now(), old = ix.g.filter((x) => x.expires && x.expires < now);
  for (const g of old) {
    const objs = await S3.list(c, `g/${g.id}/`);
    if (objs.length) await S3.delMany(c, objs.map((o) => o.key));
    console.log('smazána galerie', g.id, g.name, objs.length, 'souborů');
  }
  if (old.length) {
    const fresh = (await S3.getJSON(c, 'sys/index.json')) || { g: [] };
    fresh.g = fresh.g.filter((x) => !old.some((o) => o.id === x.id));
    await S3.putJSON(c, 'sys/index.json', fresh);
  }
  return new Response(`ok ${old.length}`);
};

export const config = { schedule: '0 3 * * *' };
