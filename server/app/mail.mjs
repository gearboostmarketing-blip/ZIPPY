// ZIPPY's emails: reminders and Zoho changes, sent through one connected Google account (Gmail's own API, so nothing depends on SMTP).
// Off for everyone until they turn it on. The Google sign-in lives only on this server.
import crypto from "node:crypto";
const TYPES = ["count", "report", "file", "zoho"], day = 864e5;
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const okMail = (s) => /^[^\s@<>",;:]+@[^\s@<>",;:]+\.[A-Za-z]{2,}$/.test(s) && s.length < 200;
const okZone = (z) => { try { new Intl.DateTimeFormat("en", { timeZone: z }); return !!z; } catch { return false; } };
export const localNow = (tz, at = new Date()) => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(at).map((x) => [x.type, x.value])); return { date: `${p.year}-${p.month}-${p.day}`, hour: +p.hour }; };
const shift = (d, n) => new Date(Date.parse(d + "T12:00:00Z") + n * day).toISOString().slice(0, 10);
const lastWeekday = (t, w) => shift(t, -((new Date(t + "T12:00:00Z").getUTCDay() - w + 7) % 7));
const lastMonthDay = (t, d) => { const on = (y, m) => { const dim = new Date(Date.UTC(y, m, 0)).getUTCDate(); return `${y}-${String(m).padStart(2, "0")}-${String(d === "last" ? dim : Math.min(+d, dim)).padStart(2, "0")}`; }, y = +t.slice(0, 4), m = +t.slice(5, 7); return on(y, m) <= t ? on(y, m) : m === 1 ? on(y - 1, 12) : on(y, m - 1); };
const nice = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
/* The same rules as Today in the app (function reminders in index.html), except that a missed monthly count doesn't silence the weekly ones. */
export function due(st, counts, entries, t) {
  const s = { remMonth: "1", remCount: "5", remReport: "5", remFile: "5", filing: "Original filed, Copy stored", ...st }, out = [], on = (v) => v && v !== "off";
  const counted = (d) => counts.some((c) => c >= shift(d, -2) && c <= t);
  if (on(s.remMonth)) { const d = lastMonthDay(t, s.remMonth); if (!counted(d)) out.push({ kind: "count", date: d, title: "Monthly safe count", text: `Due ${nice(d)}. Count the cash in the safe and record it.` }); }
  if (on(s.remCount)) { const d = lastWeekday(t, +s.remCount); if (!counted(d) && !out.some((x) => x.date === d)) out.push({ kind: "count", date: d, title: "Weekly safe count", text: `Due ${nice(d)}. Count the cash in the safe and record it.` }); }
  if (on(s.remReport)) { const d = lastWeekday(t, +s.remReport); out.push({ kind: "report", date: d, title: "Weekly report", text: `Due ${nice(d)}. Check the Log, then send the report.` }); }
  const steps = String(s.filing || "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 6);
  if (on(s.remFile) && steps.length) { const d = lastWeekday(t, +s.remFile), rc = (e) => (e.rc && e.rc.category) || "", n = entries.filter((e) => e.type === "expense" && e.date >= shift(t, -60) && e.date <= t && !(!e.reimb && ((/^\s*transfer(red)?\s+(to|out)\b/i.test(e.desc || "") && !rc(e).trim()) || /salar/i.test(rc(e)) || /\bsalar(y|ies)\b/i.test(e.desc || ""))) && steps.some((k) => !(e.filed || {})[k])).length;
    if (n) out.push({ kind: "file", date: d, title: `${n} receipt${n === 1 ? "" : "s"} to file`, text: `From the last 60 days. Steps: ${steps.join(", then ")}.` }); }
  return out;
}
/* What moved in Zoho since the last look. An advance Zoho splits over two reports is still one advance. */
export function zohoState(z) {
  const adv = {}; z.advances.forEach((a) => { const k = [a.who, a.date, a.note, a.currency].join("|"); adv[k] = Math.round(((adv[k] || 0) + a.amount) * 100) / 100; });
  return { adv, rep: Object.fromEntries(z.reports.map((r) => [r.id, [r.name, r.status]])) };
}
export function zohoChanges(was, now) {
  const out = [], money = (k, v) => `${v.toLocaleString("en-US")} ${k.split("|")[3]}`, who = (k) => { const [w, d, n] = k.split("|"); return `${w}, ${d}${n ? `, “${n}”` : ""}`; };
  for (const [k, v] of Object.entries(now.adv)) if (!(k in was.adv)) out.push({ title: `New advance in Zoho: ${money(k, v)}`, text: who(k) }); else if (was.adv[k] !== v) out.push({ title: `Advance changed in Zoho: ${money(k, was.adv[k])} is now ${money(k, v)}`, text: who(k) });
  for (const [k, v] of Object.entries(was.adv)) if (!(k in now.adv)) out.push({ title: `Advance removed or re-dated in Zoho: ${money(k, v)}`, text: who(k) });
  for (const [id, [name, st]] of Object.entries(now.rep)) if ((was.rep[id] || [])[1] !== st && was.rep[id] && /^(approved|rejected|reimbursed)$/i.test(st)) out.push({ title: `Zoho report ${st.toLowerCase()}`, text: name });
  return out;
}
const html = (items, site, name) => `<!doctype html><html><body style="margin:0;background:#f6f6f8;padding:24px 12px;font:16px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;color:#1c1a24"><div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #e4e3ea;border-radius:8px;padding:28px"><p style="margin:0 0 18px;font-weight:800;font-size:20px">ZIPPY</p><p style="margin:0 0 18px">Hi ${esc(name.split(" ")[0])},</p>${items.map((x) => `<div style="border-top:1px solid #e4e3ea;padding:14px 0"><b>${esc(x.title)}</b>${x.place ? `<span style="color:#6d6a7a"> · ${esc(x.place)}</span>` : ""}<br><span style="color:#6d6a7a">${esc(x.text)}</span></div>`).join("")}<p style="margin:18px 0 0"><a href="${site}" style="display:inline-block;background:#6b3df0;color:#fff;text-decoration:none;font-weight:600;padding:11px 18px;border-radius:6px">Open ZIPPY</a></p><p style="margin:22px 0 0;font-size:13px;color:#6d6a7a">You turned these on in ZIPPY. Change them under Settings, Emails.</p></div></body></html>`;
const plain = (items, site, name) => `Hi ${name.split(" ")[0]},\n\n${items.map((x) => `${x.title}${x.place ? ` (${x.place})` : ""}\n${x.text}`).join("\n\n")}\n\nOpen ZIPPY: ${site}\n\nChange these under Settings, Emails.\n`;
const b64 = (s) => Buffer.from(s, "utf8").toString("base64"), wrap = (s) => s.replace(/.{76}/g, "$&\r\n"), word = (s) => `=?UTF-8?B?${b64(s)}?=`;
export function message(from, to, subject, items, site, name) {
  const cut = "z" + crypto.randomBytes(12).toString("hex"), part = (t, s) => `--${cut}\r\nContent-Type: text/${t}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap(b64(s))}\r\n`;
  return `From: ZIPPY <${from}>\r\nTo: <${to}>\r\nSubject: ${word(subject)}\r\nMIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary="${cut}"\r\n\r\n${part("plain", plain(items, site, name))}${part("html", html(items, site, name))}--${cut}--\r\n`;
}
export function mailer({ SITE, REST, AUTH, service, env, fetch, zohoData, body, json, fail }) {
  const ID = env.GOOGLE_CLIENT_ID, KEY = env.GOOGLE_CLIENT_SECRET, G = env.GOOGLE_TEST_URL, TOKEN = G ? G + "/token" : "https://oauth2.googleapis.com/token", SEND = G ? G + "/send" : "https://gmail.googleapis.com/gmail/v1/users/me/messages/send", BACK = SITE + "/functions/v1/mail/callback";
  const eq = (v) => "eq." + encodeURIComponent(v);
  async function db(method, p, d, prefer = "return=minimal") { const r = await fetch(`${REST}/${p}`, { method, headers: { Authorization: "Bearer " + service, "Content-Type": "application/json", Prefer: prefer }, body: d === undefined ? undefined : JSON.stringify(d) }); if (!r.ok) throw new Error(`Database: ${(await r.text()).slice(0, 300)}`); const t = await r.text(); return t ? JSON.parse(t) : null; }
  const save = (t, on, d) => db("POST", `${t}?on_conflict=${on}`, d, "resolution=merge-duplicates,return=minimal");
  async function who(req) {
    if (!/^Bearer .+/.test(req.headers.authorization || "")) throw fail(401, "Please sign in again.");
    const r = await fetch(AUTH + "/user", { headers: { Authorization: req.headers.authorization } }); if (!r.ok) throw fail(401, "JWT expired"); const u = await r.json();
    const m = (await db("GET", `members?select=id,org_id,role,name,email&active=eq.true&user_id=${eq(u.id)}`))[0]; if (!m) throw fail(403, "This login isn't an active member."); if (!["admin", "bookkeeper"].includes(m.role)) throw fail(403, "Only admins and bookkeepers get reminder emails."); return { ...m, login: u.email || "" };
  }
  const tokens = new Map();
  async function access(c) {
    const h = tokens.get(c.org_id); if (h && h.until > Date.now() && h.of === c.refresh_token) return h.token;
    const r = await fetch(TOKEN, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: ID, client_secret: KEY, refresh_token: c.refresh_token, grant_type: "refresh_token" }) }), t = await r.json().catch(() => ({}));
    if (!t.access_token) throw new Error(t.error === "invalid_grant" ? "Google signed ZIPPY out. Connect Google again." : `Google: ${t.error_description || t.error || r.status}`);
    tokens.set(c.org_id, { token: t.access_token, until: Date.now() + (t.expires_in - 120) * 1000, of: c.refresh_token }); return t.access_token;
  }
  async function send(c, to, name, subject, items) {
    try {
      const r = await fetch(SEND, { method: "POST", headers: { Authorization: "Bearer " + await access(c), "Content-Type": "application/json" }, body: JSON.stringify({ raw: Buffer.from(message(c.address, to, subject, items, SITE, name)).toString("base64url") }) });
      if (!r.ok) { const d = await r.json().catch(() => ({})); if (r.status === 401) tokens.delete(c.org_id); throw new Error(`Google: ${d.error?.message || r.status}`); }
      if (c.last_error) { await db("PATCH", `mail_connection?org_id=${eq(c.org_id)}`, { last_error: null }); c.last_error = null; }
    } catch (e) { if (c.last_error !== e.message) { await db("PATCH", `mail_connection?org_id=${eq(c.org_id)}`, { last_error: e.message.slice(0, 300) }).catch(() => {}); c.last_error = e.message; } throw e; }
  }
  const conn = async (org) => (await db("GET", `mail_connection?select=*&org_id=${eq(org)}`))[0];
  const clean = (p, was = {}) => { const o = { on: !!p.on, email: String(p.email ?? was.email ?? "").trim(), hour: Math.min(23, Math.max(0, Math.round(+p.hour) || 0)), tz: okZone(p.tz) ? p.tz : "UTC" }; TYPES.forEach((k) => o[k] = !!p[k]); if (o.on && !okMail(o.email)) throw fail(400, "That email address doesn’t look right."); return o; };
  async function handle(req, res, url) {
    if (req.method === "GET" && url.pathname.endsWith("/callback")) return callback(res, url);
    if (req.method !== "POST") throw fail(405, "Not allowed");
    const m = await who(req), b = JSON.parse((await body(req, 1e5)).toString() || "{}"), admin = m.role === "admin";
    if (b.action === "status") { const c = await conn(m.org_id), people = (await db("GET", `members?select=id,name,email,role&active=eq.true&role=in.(admin,bookkeeper)&org_id=${eq(m.org_id)}&order=name`)).filter((x) => admin || x.id === m.id), P = await db("GET", `notify_prefs?select=member_id,prefs&org_id=${eq(m.org_id)}`);
      return json(res, 200, { ready: !!(ID && KEY), address: c ? c.address : null, error: c ? c.last_error : null, me: m.id, people: people.map((x) => ({ id: x.id, name: x.name, prefs: (P.find((y) => y.member_id === x.id) || {}).prefs || { on: false, email: (x.id === m.id ? m.login : "") || x.email || "", hour: 8, tz: null, count: true, report: true, file: true, zoho: true } })) }); }
    if (b.action === "save" || b.action === "test") { const id = b.member_id && admin ? String(b.member_id) : m.id, to = (await db("GET", `members?select=id,name&active=eq.true&role=in.(admin,bookkeeper)&org_id=${eq(m.org_id)}&id=${eq(id)}`))[0]; if (!to) throw fail(404, "That person isn’t here any more.");
      if (b.action === "save") { await save("notify_prefs", "member_id", { member_id: id, org_id: m.org_id, prefs: clean(b.prefs || {}) }); return json(res, 200, { ok: true }); }
      const c = await conn(m.org_id), p = (await db("GET", `notify_prefs?select=prefs&member_id=${eq(id)}`))[0]; if (!c) throw fail(400, "Connect Google first."); if (!p || !okMail(p.prefs.email)) throw fail(400, "Turn on emails and give an address first.");
      try { await send(c, p.prefs.email, to.name, "Test from ZIPPY", [{ title: "Emails are working", text: "Reminders and Zoho changes will arrive like this one." }]); } catch (e) { throw fail(502, e.message); } return json(res, 200, { ok: true, to: p.prefs.email }); }
    if (!admin) throw fail(403, "Only an admin can do that.");
    if (b.action === "connect") { if (!ID || !KEY) throw fail(400, "The server needs Google’s keys first."); const state = crypto.randomBytes(24).toString("hex"); await db("DELETE", `mail_state?created_at=lt.${new Date(Date.now() - day).toISOString()}`); await db("POST", "mail_state", { state, org_id: m.org_id, member_id: m.id });
      return json(res, 200, { url: "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({ client_id: ID, redirect_uri: BACK, response_type: "code", scope: "openid email https://www.googleapis.com/auth/gmail.send", access_type: "offline", prompt: "consent select_account", state }) }); }
    if (b.action === "disconnect") { await db("DELETE", `mail_connection?org_id=${eq(m.org_id)}`); tokens.delete(m.org_id); return json(res, 200, { ok: true }); }
    if (b.action === "run" && G) { await run(b.at ? new Date(b.at) : new Date()); return json(res, 200, { ok: true }); }   // test copies only
    throw fail(400, "Unknown action.");
  }
  async function callback(res, url) {
    const page = (t, x) => { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }); res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(t)}</title><body style="font:16px/1.5 system-ui,sans-serif;max-width:460px;margin:15vh auto;padding:0 20px;color:#1c1a24"><h1 style="font-size:22px">${esc(t)}</h1><p>${esc(x)}</p></body>`); };
    const q = url.searchParams, st = /^[0-9a-f]{48}$/.test(q.get("state") || "") ? (await db("GET", `mail_state?select=*&state=${eq(q.get("state"))}`))[0] : null; if (st) await db("DELETE", `mail_state?state=${eq(st.state)}`);
    if (q.get("error")) return page("Google wasn’t connected", `Google said: ${q.get("error")}. Close this tab and try again from ZIPPY.`);
    if (!st || Date.now() - Date.parse(st.created_at) > 18e5) return page("This link has expired", "Close this tab and click Connect Google in ZIPPY again.");
    const r = await fetch(TOKEN, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code: q.get("code") || "", client_id: ID, client_secret: KEY, redirect_uri: BACK, grant_type: "authorization_code" }) }), t = await r.json().catch(() => ({}));
    if (!t.refresh_token) return page("Google wasn’t connected", `Google didn’t give a lasting sign-in (${t.error || r.status}). Close this tab and try again.`);
    if (!/gmail\.send/.test(t.scope || "")) return page("One box was left unticked", "Google asks whether ZIPPY may send email. Tick that box, then try again from ZIPPY.");
    let address = ""; try { address = JSON.parse(Buffer.from(t.id_token.split(".")[1], "base64url").toString()).email; } catch { /* checked below */ } if (!okMail(address || "")) return page("Google wasn’t connected", "Google didn’t say which address this is. Close this tab and try again.");
    await save("mail_connection", "org_id", { org_id: st.org_id, address, refresh_token: t.refresh_token, connected_by: st.member_id, connected_at: new Date().toISOString(), last_error: null }); page("Google is connected", `ZIPPY will send its emails from ${address}. Close this tab and go back to ZIPPY.`);
  }
  async function run(at = new Date()) {
    for (const c of await db("GET", "mail_connection?select=*")) {
      const org = eq(c.org_id), P = (await db("GET", `notify_prefs?select=member_id,prefs&org_id=${org}`)).filter((x) => x.prefs.on && okMail(x.prefs.email)); if (!P.length) continue;
      const M = await db("GET", `members?select=id,name,role&active=eq.true&role=in.(admin,bookkeeper)&org_id=${org}`), places = await db("GET", `locations?select=id,name&active=eq.true&org_id=${org}&order=created_at`), ML = await db("GET", "member_locations?select=member_id,location_id"), st = ((await db("GET", `orgs?select=settings&id=${org}`))[0] || {}).settings || {};
      const jobs = P.map((p) => ({ p: p.prefs, m: M.find((x) => x.id === p.member_id), n: localNow(okZone(p.prefs.tz) ? p.prefs.tz : "UTC", at) })).filter((x) => x.m), items = new Map(jobs.map((j) => [j, []])), sent = new Set((await db("GET", `notify_sent?select=member_id,key&at=gte.${new Date(at - 120 * day).toISOString()}`)).map((x) => x.member_id + x.key));
      const ready = jobs.filter((j) => j.n.hour >= j.p.hour && (j.p.count || j.p.report || j.p.file));
      if (ready.length) for (const L of places) {
        const from = shift(at.toISOString().slice(0, 10), -63), R = await db("GET", `records?select=kind,data&deleted=is.false&location_id=${eq(L.id)}&kind=in.(count,entry)&data->>date=gte.${from}`); if (!R.length) continue;
        const counts = R.filter((x) => x.kind === "count" || x.data.type === "count").map((x) => x.data.date), entries = R.filter((x) => x.kind === "entry").map((x) => x.data);
        for (const j of ready) { if (j.m.role !== "admin" && !ML.some((x) => x.member_id === j.m.id && x.location_id === L.id)) continue;
          due(st, counts, entries, j.n.date).filter((x) => j.p[x.kind] && x.date >= shift(j.n.date, -1)).forEach((x) => items.get(j).push({ ...x, place: places.length > 1 ? L.name : "", key: `${x.kind}:${L.id}:${x.date}` })); } }   // the day itself, or the next day if the server was off
      let now = null, seen = null; const W = jobs.filter((j) => j.p.zoho);
      if (W.length) try { const z = await zohoData(c.org_id); if (z) { now = zohoState(z); seen = (await db("GET", `notify_seen?select=data&org_id=${org}`))[0]; if (seen) zohoChanges(seen.data, now).forEach((x) => { const key = "zoho:" + crypto.createHash("sha256").update(x.title + x.text + JSON.stringify(seen.data)).digest("hex").slice(0, 24); W.forEach((j) => items.get(j).push({ ...x, kind: "zoho", key })); }); } } catch (e) { console.error("mail: Zoho not read:", e.message); }
      let bad = false;
      for (const [j, all] of items) { const todo = all.filter((x) => !sent.has(j.m.id + x.key)); if (!todo.length) continue;
        try { await send(c, j.p.email, j.m.name, todo.length === 1 ? todo[0].title : `${todo[0].title}, and ${todo.length - 1} more`, todo); await db("POST", "notify_sent?on_conflict=member_id,key", todo.map((x) => ({ member_id: j.m.id, key: x.key, at: at.toISOString() })), "resolution=ignore-duplicates,return=minimal"); } catch (e) { bad = true; console.error("mail:", e.message); } }
      if (now && (!seen || (!bad && JSON.stringify(seen.data) !== JSON.stringify(now)))) await save("notify_seen", "org_id", { org_id: c.org_id, data: now });
    }
  }
  let busy = false; const tick = async () => { if (busy || !ID) return; busy = true; try { await run(); } catch (e) { console.error("mail:", e.message); } finally { busy = false; } };
  if (!G) { setTimeout(tick, 60e3).unref(); setInterval(tick, 15 * 60e3).unref(); }
  return { handle, run };
}
