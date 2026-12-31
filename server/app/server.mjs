// ZIPPY's own small server: the app itself, receipt photos, and the Zoho connection. Logins and data have their own services behind Caddy.
import { mailer } from "./mail.mjs"; import http from "node:http"; import fs from "node:fs"; import fsp from "node:fs/promises"; import path from "node:path"; import crypto from "node:crypto"; import { fileURLToPath, pathToFileURL } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.resolve(HERE, "../.."), env = process.env;
const need = (k) => { if (!env[k]) { console.error("Missing setting: " + k); process.exit(1); } return env[k]; };
const SITE = need("SITE_URL").replace(/\/$/, ""), SECRET = need("JWT_SECRET"), REST = need("REST_URL"), AUTH = need("AUTH_URL"), PHOTOS = path.resolve(need("PHOTO_DIR")), PORT = +(env.PORT || 8080);
const b64 = (x) => Buffer.from(x).toString("base64url"), hmac = (s, k = SECRET) => crypto.createHmac("sha256", k).update(s).digest("base64url");
const jwt = (claims) => { const h = b64(JSON.stringify({ alg: "HS256", typ: "JWT" })), p = b64(JSON.stringify(claims)); return `${h}.${p}.${hmac(h + "." + p)}`; };
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const PHOTO = /^[0-9a-f-]{36}\/[0-9a-f-]{36}\/[0-9a-f-]{36}\/[A-Za-z0-9_-]{1,80}\.(jpg|jpeg|png)$/, SIGN = hmac("photo links");
const fail = (status, message) => Object.assign(new Error(message), { status });
const realFetch = globalThis.fetch;
// ---------- photos: the database decides who may do what
async function allowed(auth, p, writing) {
  if (!/^Bearer \S+$/.test(auth || "")) throw fail(401, "Please sign in again.");
  if (!PHOTO.test(p)) throw fail(400, "That isn't a receipt photo.");
  const r = await realFetch(`${REST}/rpc/photo_ok`, { method: "POST", headers: { Authorization: auth, "Content-Type": "application/json" }, body: JSON.stringify({ p, writing }) });
  if (r.status === 401) throw fail(401, "JWT expired"); if (!r.ok || (await r.json()) !== true) throw fail(403, "You don't have permission to do that.");
}
const body = (req, max) => new Promise((ok, no) => { const parts = []; let n = 0; req.on("data", (c) => { n += c.length; if (n > max) { no(fail(413, "That file is too big.")); req.destroy(); } else parts.push(c); }); req.on("end", () => ok(Buffer.concat(parts))); req.on("error", no); });
async function photo(req, res, url) {
  const m = url.pathname.match(/^\/storage\/v1\/object\/(sign\/)?receipts\/(.+)$/); if (!m) throw fail(404, "Not found"); const p = decodeURIComponent(m[2]); if (!PHOTO.test(p)) throw fail(400, "That isn't a receipt photo.");
  const file = path.join(PHOTOS, p), send = async () => { let d; try { d = await fsp.readFile(file); } catch { throw fail(404, "Photo not found."); } res.writeHead(200, { "Content-Type": p.endsWith("png") ? "image/png" : "image/jpeg", "Cache-Control": "private, max-age=3600" }); res.end(d); };
  if (req.method === "GET") {
    if (m[1]) { const [exp, sig] = String(url.searchParams.get("token")).split("."); if (!(+exp > Date.now() / 1000) || !same(sig, hmac(`${p}|${exp}`, SIGN))) throw fail(403, "This photo link has expired."); return send(); }
    await allowed(req.headers.authorization, p, false); return send();
  }
  if (req.method !== "POST") throw fail(405, "Not allowed");
  if (m[1]) { await allowed(req.headers.authorization, p, false); const exp = Math.floor(Date.now() / 1000) + 3600; return json(res, 200, { signedURL: `/object/sign/receipts/${p.split("/").map(encodeURIComponent).join("/")}?token=${exp}.${hmac(`${p}|${exp}`, SIGN)}` }); }
  await allowed(req.headers.authorization, p, true); const d = await body(req, 12e6), jpg = d[0] === 0xff && d[1] === 0xd8, png = d.subarray(0, 4).toString("hex") === "89504e47";
  if (!jpg && !png) throw fail(400, "Only JPG or PNG photos can be saved."); await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomBytes(4).toString("hex")}.tmp`; await fsp.writeFile(tmp, d); await fsp.rename(tmp, file); json(res, 200, { Key: "receipts/" + p });
}
const json = (res, status, d) => { res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(d)); };
// ---------- Zoho: the same code that runs on Supabase, pointed at this server's own services
const service = jwt({ role: "service_role", aud: "authenticated", iss: "zippy", exp: Math.floor(Date.now() / 1000) + 10 * 365 * 864e2 }); let zoho = null;
globalThis.Deno = { env: { get: (k) => ({ SUPABASE_URL: SITE, SUPABASE_SERVICE_ROLE_KEY: service, SUPABASE_ANON_KEY: "zippy", ZOHO_CLIENT_ID: env.ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET: env.ZOHO_CLIENT_SECRET })[k] }, serve: (h) => { zoho = h; } };
globalThis.fetch = async (u, o) => { u = String(u);
  if (u.startsWith(SITE + "/rest/v1")) return realFetch(REST + u.slice(SITE.length + 8), o); if (u.startsWith(SITE + "/auth/v1")) return realFetch(AUTH + u.slice(SITE.length + 8), o);
  const s = SITE + "/storage/v1/object/receipts/"; if (u.startsWith(s)) { const p = decodeURIComponent(u.slice(s.length)); if (!PHOTO.test(p)) return new Response("", { status: 400 }); try { return new Response(await fsp.readFile(path.join(PHOTOS, p)), { headers: { "Content-Type": p.endsWith("png") ? "image/png" : "image/jpeg" } }); } catch { return new Response("", { status: 404 }); } }
  return realFetch(u, o); };
await import(pathToFileURL(path.join(ROOT, "supabase/functions/zoho/index.ts")).href);
const mail = mailer({ SITE, REST, AUTH, service, env, fetch: realFetch, zohoData: (org) => globalThis.zippyAdvances(org, env.GOOGLE_TEST_URL ? 0 : undefined), body, json, fail });
async function runZoho(req, res, url) {
  const d = req.method === "GET" ? undefined : await body(req, 16e6), r = await zoho(new Request(SITE + url.pathname + url.search, { method: req.method, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => ["authorization", "apikey", "content-type"].includes(k))), body: d }));
  res.writeHead(r.status, { ...Object.fromEntries(r.headers), "Cache-Control": "no-store" }); res.end(Buffer.from(await r.arrayBuffer()));
}
// ---------- the app
const page = fs.readFileSync(path.join(ROOT, "index.html"), "utf8").replace("<head>", `<head>\n<script>window.ZIPPY_SERVER=true</script>\n<link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><meta name="theme-color" content="#16131F"><meta name="apple-mobile-web-app-capable" content="yes">`);
const version = crypto.createHash("sha256").update(page).digest("hex").slice(0, 12), sw = fs.readFileSync(path.join(HERE, "../public/sw.js"), "utf8").replace("__VERSION__", version);
const files = { "/manifest.webmanifest": "application/manifest+json", "/icon-192.png": "image/png", "/icon-512.png": "image/png", "/apple-touch-icon.png": "image/png" };
http.createServer(async (req, res) => {
  const url = new URL(req.url, SITE); res.setHeader("X-Content-Type-Options", "nosniff");
  try {
    if (url.pathname.startsWith("/storage/v1/")) return await photo(req, res, url);
    if (/^\/functions\/v1\/zoho(\/callback)?$/.test(url.pathname)) return await runZoho(req, res, url);
    if (/^\/functions\/v1\/mail(\/callback)?$/.test(url.pathname)) return await mail.handle(req, res, url);
    if (req.method !== "GET" && req.method !== "HEAD") throw fail(404, "Not found");
    if (url.pathname === "/health") { const r = await realFetch(REST + "/", { method: "HEAD" }).catch(() => null), a = await realFetch(AUTH + "/health").catch(() => null); const ok = !!(r && r.status < 500 && a && a.ok); return json(res, ok ? 200 : 503, { ok, version }); }
    if (url.pathname === "/" || url.pathname === "/index.html") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" }); return res.end(page); }
    if (url.pathname === "/sw.js") { res.writeHead(200, { "Content-Type": "text/javascript", "Cache-Control": "no-cache" }); return res.end(sw); }
    if (files[url.pathname]) { const d = await fsp.readFile(path.join(HERE, "../public", url.pathname)); res.writeHead(200, { "Content-Type": files[url.pathname], "Cache-Control": "max-age=86400" }); return res.end(d); }
    throw fail(404, "Not found");
  } catch (e) { if (!e.status) console.error(e); if (!res.headersSent) json(res, e.status || 500, { message: e.status ? e.message : "Something went wrong on the ZIPPY server." }); else res.end(); }
}).listen(PORT, () => console.log(`ZIPPY ${version} on ${PORT}`));
