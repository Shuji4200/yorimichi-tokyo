// お店ごとの「いいね」と「保存」の数だけを数える。誰が押したかは保存しない。
// POST /api/like {s:店のid, d:1か-1}   GET /api/likes → {店のid: 数}（MIN 以上の店だけ）
import { DurableObject } from "cloudflare:workers";
import SHOPS from "./shops.json";
const OK = new Set(SHOPS), MIN = 10, HOUR = 36e5, PER_HOUR = 60;
const json = (o, s = 200, h = {}) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store", ...h } });

export class Likes extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS likes(s TEXT PRIMARY KEY, n INTEGER NOT NULL)");
    this.seen = new Map(); // 水増しを防ぐためだけに、IPアドレスをメモリーに最長1時間置く。保存はしない
  }
  add(s, d, ip) {
    const now = Date.now();
    for (const [k, v] of this.seen) if (now - v.t > HOUR) this.seen.delete(k);
    const v = this.seen.get(ip) || { t: now, c: 0, on: new Set() };
    this.seen.set(ip, v);
    if (++v.c > PER_HOUR || (d > 0 && v.on.has(s))) return false;
    if (d > 0) {
      v.on.add(s);
      this.sql.exec("INSERT INTO likes VALUES(?,1) ON CONFLICT(s) DO UPDATE SET n=n+1", s);
    } else {
      v.on.delete(s);
      this.sql.exec("UPDATE likes SET n=n-1 WHERE s=? AND n>0", s);
    }
    return true;
  }
  list() {
    return Object.fromEntries(this.sql.exec("SELECT s,n FROM likes WHERE n>=? ORDER BY s", MIN).toArray().map(r => [r.s, r.n]));
  }
}

export default {
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
    if (!u.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    const box = () => env.LIKES.get(env.LIKES.idFromName("all"));
    try {
      if (u.pathname === "/api/likes" && req.method === "GET") {
        const key = new Request(u.origin + "/api/likes"), hit = await caches.default.match(key);
        if (hit) return hit;
        const r = json(await box().list(), 200, { "cache-control": "public, max-age=300", "x-robots-tag": "noindex" });
        ctx.waitUntil(caches.default.put(key, r.clone()));
        return r;
      }
      if (u.pathname === "/api/like" && req.method === "POST") {
        if (req.headers.get("origin") !== u.origin) return json({ ok: false }, 403);
        const t = await req.text();
        if (t.length > 200) return json({ ok: false }, 413);
        let b; try { b = JSON.parse(t) } catch { return json({ ok: false }, 400) }
        if (!b || !OK.has(b.s) || (b.d !== 1 && b.d !== -1)) return json({ ok: false }, 400);
        return json({ ok: await box().add(b.s, b.d, req.headers.get("cf-connecting-ip") || "") });
      }
    } catch { return json({ ok: false }, 503) }
    return json({ ok: false }, 404);
  }
};
