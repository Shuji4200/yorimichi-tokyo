// お店ごとの「いいね」と「保存」の数だけを数える。誰が押したかは保存しない。
// 内訳（言語、国や地域、誰と行くか）は、お店ごとに別々の人数として数える。組み合わせは残さない。サイトには出さず、Cloudflareの画面だけで見る
// POST /api/like {s:店のid, d:1か-1, l:言語, c:国や地域, w:誰と}   GET /api/likes → {店のid: 数}（MIN 以上の店だけ）
import { DurableObject } from "cloudflare:workers";
import SHOPS from "./shops.json";
const OK = new Set(SHOPS), MIN = 10, HOUR = 36e5, PER_HOUR = 60;
const SEG = { l: new Set(["ja", "en", "ko", "tw", "cn"]), c: new Set(["kr", "cn", "tw", "us", "hk", "th", "au", "ph", "sg", "ca", "gb", "fr", "de", "jp", "xx"]), w: new Set(["solo", "group", "family"]) };
const json = (o, s = 200, h = {}) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store", ...h } });

export class Likes extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS likes(s TEXT PRIMARY KEY, n INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS seg(s TEXT, k TEXT, v TEXT, n INTEGER NOT NULL, PRIMARY KEY(s,k,v))");
    this.seen = new Map(); // 水増しを防ぐためだけに、IPアドレスをメモリーに最長1時間置く。保存はしない
  }
  add(s, d, ip, g = {}) {
    const now = Date.now();
    for (const [k, v] of this.seen) if (now - v.t > HOUR) this.seen.delete(k);
    const v = this.seen.get(ip) || { t: now, c: 0, on: new Set() };
    this.seen.set(ip, v);
    if (++v.c > PER_HOUR || (d > 0 && v.on.has(s))) return false;
    if (d > 0) {
      v.on.add(s);
      this.sql.exec("INSERT INTO likes VALUES(?,1) ON CONFLICT(s) DO UPDATE SET n=n+1", s);
      for (const [k, x] of Object.entries(g)) this.sql.exec("INSERT INTO seg VALUES(?,?,?,1) ON CONFLICT(s,k,v) DO UPDATE SET n=n+1", s, k, x);
    } else {
      v.on.delete(s);
      this.sql.exec("UPDATE likes SET n=n-1 WHERE s=? AND n>0", s);
      for (const [k, x] of Object.entries(g)) this.sql.exec("UPDATE seg SET n=n-1 WHERE s=? AND k=? AND v=? AND n>0", s, k, x);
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
    // www や http で来た人と検索エンジンを、https://maptokyo.com の同じページへ送る（検索の評価を1つにまとめる）
    if (u.hostname === "www.maptokyo.com" || (u.hostname === "maptokyo.com" && u.protocol === "http:")) {
      u.hostname = "maptokyo.com"; u.protocol = "https:"; u.port = "";
      return Response.redirect(u.href, 301);
    }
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
        const g = {};
        for (const k in SEG) if (b[k] !== undefined) { if (!SEG[k].has(b[k])) return json({ ok: false }, 400); g[k] = b[k]; }
        return json({ ok: await box().add(b.s, b.d, req.headers.get("cf-connecting-ip") || "", g) });
      }
    } catch { return json({ ok: false }, 503) }
    return json({ ok: false }, 404);
  }
};
