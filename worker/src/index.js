// Rune Daily rarity API (Cloudflare Worker + D1).
// POST /answer {day,i,pid,key} -> {total,count}   (one vote per player per prompt per day)
// GET  /stats?day=YYYY-MM-DD&i=0 -> {total,counts:{key:n}}
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '86400',
};
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', ...CORS } });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PID = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_KEYS = 300; // distinct answers per prompt per day, bounds abuse

const dayOk = (d) => typeof d === 'string' && DAY.test(d) && Math.abs(Date.parse(d + 'T00:00:00Z') - Date.now()) <= 2 * 864e5;
const idxOk = (i) => Number.isInteger(i) && i >= 0 && i <= 4;
const normKey = (k) => String(k).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

async function totals(db, day, i, key) {
  const [t, c] = await db.batch([
    db.prepare('SELECT COUNT(*) AS n FROM votes WHERE day=? AND i=?').bind(day, i),
    db.prepare('SELECT n FROM counts WHERE day=? AND i=? AND key=?').bind(day, i, key),
  ]);
  return { total: t.results[0]?.n || 0, count: c.results[0]?.n || 0 };
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(req.url);

    if (url.pathname === '/answer' && req.method === 'POST') {
      let body;
      try { const txt = await req.text(); if (txt.length > 1000) return json({ error: 'too large' }, 413); body = JSON.parse(txt); } catch { return json({ error: 'bad json' }, 400); }
      const { day, i, pid } = body || {};
      const key = typeof body?.key === 'string' ? normKey(body.key) : '';
      if (!dayOk(day) || !idxOk(i) || !PID.test(pid || '') || !key || key.length > 60) return json({ error: 'invalid' }, 400);

      const known = await env.DB.prepare('SELECT 1 AS x FROM counts WHERE day=? AND i=? AND key=?').bind(day, i, key).first();
      if (!known) {
        const k = await env.DB.prepare('SELECT COUNT(*) AS n FROM counts WHERE day=? AND i=?').bind(day, i).first();
        if ((k?.n || 0) >= MAX_KEYS) return json({ error: 'full' }, 429);
      }
      const ins = await env.DB.prepare('INSERT OR IGNORE INTO votes (day,i,pid,key) VALUES (?,?,?,?)').bind(day, i, pid, key).run();
      if (ins.meta?.changes === 1) {
        await env.DB.prepare('INSERT INTO counts (day,i,key,n) VALUES (?,?,?,1) ON CONFLICT(day,i,key) DO UPDATE SET n=n+1').bind(day, i, key).run();
      }
      return json(await totals(env.DB, day, i, key));
    }

    if (url.pathname === '/stats' && req.method === 'GET') {
      const day = url.searchParams.get('day'), i = Number(url.searchParams.get('i'));
      if (!dayOk(day) && !DAY.test(day || '')) return json({ error: 'invalid' }, 400);
      if (!idxOk(i)) return json({ error: 'invalid' }, 400);
      const t = await env.DB.prepare('SELECT COUNT(*) AS n FROM votes WHERE day=? AND i=?').bind(day, i).first();
      const rows = await env.DB.prepare('SELECT key, n FROM counts WHERE day=? AND i=? ORDER BY n DESC LIMIT 100').bind(day, i).all();
      return json({ total: t?.n || 0, counts: Object.fromEntries((rows.results || []).map((r) => [r.key, r.n])) });
    }

    return json({ ok: true, name: 'rune-daily-api' });
  },
};
