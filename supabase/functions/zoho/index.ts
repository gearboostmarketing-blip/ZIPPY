// ZIPPY ↔ Zoho Expense, running in HOH cloud (Supabase Edge Function "zoho").
// The Zoho login lives only here: ZIPPY computers ask this function to connect, look things up,
// send a month's report and attach receipts. Deploy with "Verify JWT" OFF: Zoho's sign-in page
// returns to /callback without a Supabase login, so this file checks the login itself.
//
// Secrets (Supabase → Edge Functions → Secrets): ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET.
// SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.

const SB_URL = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/$/, "");
const SRK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const ANON = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const ZID = Deno.env.get("ZOHO_CLIENT_ID") ?? "";
const ZSECRET = Deno.env.get("ZOHO_CLIENT_SECRET") ?? "";
const REDIRECT = `${SB_URL}/functions/v1/zoho/callback`;
const SCOPE = "ZohoExpense.fullaccess.ALL";
const ACCOUNTS_RE = /^https:\/\/accounts\.zoho\.(com|eu|in|com\.au|jp|ca|com\.cn|sa|uk)$/;
const API_RE = /^https:\/\/www\.zohoapis\.(com|eu|in|com\.au|jp|ca|com\.cn|sa|uk)$/;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
class Fail extends Error { constructor(msg: string, public status = 400) { super(msg); } }

// ---------- database (service role; RLS keeps the app out of these tables) ----------
async function db(method: string, path: string, body?: unknown, prefer?: string) {
  const h: Record<string, string> = { apikey: SRK, Authorization: `Bearer ${SRK}` };
  if (body !== undefined) h["Content-Type"] = "application/json";
  if (prefer) h.Prefer = prefer;
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text();
  if (!r.ok) throw new Fail(`Database: ${t.slice(0, 300)}`, 500);
  return t ? JSON.parse(t) : null;
}
const eq = (v: string) => `eq.${encodeURIComponent(v)}`;

// ---------- who is calling? ----------
type Member = { id: string; org_id: string; role: string; name: string };
async function caller(req: Request): Promise<Member> {
  const auth = req.headers.get("authorization") ?? "";
  if (!/^Bearer .+/.test(auth)) throw new Fail("Sign in to HOH cloud first.", 401);
  const r = await fetch(`${SB_URL}/auth/v1/user`, { headers: { apikey: ANON, Authorization: auth } });
  if (!r.ok) throw new Fail("Your HOH cloud login has expired. Sign in again.", 401);
  const user = await r.json();
  const rows = await db("GET", `members?select=id,org_id,role,name&active=eq.true&user_id=${eq(user.id)}`);
  if (!rows?.length) throw new Fail("This login isn't an active HOH member.", 403);
  return rows[0];
}
async function needBooks(m: Member, locationId: string) {
  if (m.role === "admin") return;
  if (m.role !== "bookkeeper") throw new Fail("Only admins and bookkeepers can send to Zoho.", 403);
  const ok = await db("GET", `member_locations?select=location_id&member_id=${eq(m.id)}&location_id=${eq(locationId)}`);
  if (!ok?.length) throw new Fail("You don't keep the books for this location.", 403);
}
const needAdmin = (m: Member) => { if (m.role !== "admin") throw new Fail("Only an admin can connect or disconnect Zoho.", 403); };

// ---------- Zoho ----------
type Conn = { org_id: string; refresh_token: string; access_token: string | null; access_expires: string | null;
  accounts_server: string; api_domain: string; zoho_org_id: string | null; zoho_org_name: string | null };

async function getConn(orgId: string): Promise<Conn> {
  const rows = await db("GET", `zoho_connection?select=*&org_id=${eq(orgId)}`);
  if (!rows?.length) throw new Fail("Zoho isn't connected yet. An admin can connect it on the Zoho page.", 409);
  return rows[0];
}
async function tokenFor(c: Conn): Promise<string> {
  if (c.access_token && c.access_expires && new Date(c.access_expires).getTime() > Date.now() + 60_000) return c.access_token;
  const q = new URLSearchParams({ refresh_token: c.refresh_token, client_id: ZID, client_secret: ZSECRET, grant_type: "refresh_token" });
  const r = await fetch(`${c.accounts_server}/oauth/v2/token?${q}`, { method: "POST" });
  const d = await r.json().catch(() => ({}));
  if (!d.access_token) throw new Fail(`Zoho sign-in has expired (${d.error ?? r.status}). An admin needs to connect Zoho again.`, 409);
  c.access_token = d.access_token;
  // Zoho gives expires_in in milliseconds on some data centres and seconds on others
  const raw = Number(d.expires_in_sec) || Number(d.expires_in) || 3600, secs = raw > 100000 ? raw / 1000 : raw;
  c.access_expires = new Date(Date.now() + secs * 1000).toISOString();
  await db("PATCH", `zoho_connection?org_id=${eq(c.org_id)}`, { access_token: c.access_token, access_expires: c.access_expires }, "return=minimal");
  return c.access_token!;
}
class ZohoError extends Error { constructor(msg: string, public code: number, public status: number) { super(msg); } }
async function zoho(c: Conn, method: string, path: string, body?: unknown, form?: FormData, retried = false): Promise<any> {
  const h: Record<string, string> = { Authorization: `Zoho-oauthtoken ${await tokenFor(c)}` };
  if (c.zoho_org_id) h["X-com-zoho-expense-organizationid"] = c.zoho_org_id;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const r = await fetch(`${c.api_domain}/expense/v1${path}`, { method, headers: h, body: form ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const d = await r.json().catch(() => ({}));
  if (r.status === 429 && !retried) { await new Promise((s) => setTimeout(s, 4000)); return zoho(c, method, path, body, form, true); }
  if (r.status === 401 && !retried) { c.access_token = null; return zoho(c, method, path, body, form, true); }
  if (!r.ok || (d.code !== undefined && d.code !== 0)) throw new ZohoError(d.message ?? `Zoho error ${r.status}`, d.code ?? -1, r.status);
  return d;
}
async function listAll(c: Conn, path: string, key: string[]): Promise<any[]> {
  const out: any[] = [];
  for (let page = 1; page <= 10; page++) {
    const d = await zoho(c, "GET", `${path}${path.includes("?") ? "&" : "?"}page=${page}&per_page=200`);
    const arr = key.map((k) => d[k]).find(Array.isArray) ?? [];
    out.push(...arr);
    if (!d.page_context?.has_more_page) break;
  }
  return out;
}
// Some organisations have no customers page at all; Zoho then answers "Invalid URL Passed". That is not an error to show.
const customersOf = async (c: Conn) => { for (const p of ["/customers", "/contacts"]) try { return await listAll(c, p, ["customers", "contacts"]); } catch (e) { if (!/invalid url/i.test((e as Error).message)) throw e; } return []; };
const norm = (s: unknown) => String(s ?? "").trim().toLowerCase();

type Form = { cats: { id: string; name: string }[]; projects: { id: string; name: string; customer: string }[]; paid: { id: string; name: string }[]; merchants: { id: string; name: string }[];
  tags: { id: string; name: string; must: boolean; options: { id: string; name: string }[] }[]; personal: { id: string; hint: string } | null; mustProject: boolean };
const formCache = new Map<string, { at: number; form: Form }>();
async function formOf(c: Conn): Promise<Form> {
  const hit = formCache.get(c.org_id); if (hit && Date.now() - hit.at < 300_000) return hit.form;   // Zoho allows a limited number of calls a day
  await tokenFor(c);
  const [cats, projects, page, merchants] = await Promise.all([listAll(c, "/expensecategories", ["expense_accounts", "expense_categories", "categories"]),
    listAll(c, "/projects", ["projects"]), zoho(c, "GET", "/expenses/editpage"), listAll(c, "/merchants", ["merchants"]).catch(() => [])]);
  const layout: any[] = page.page_layout ?? [], pf = layout.find((x) => x.data_type === "check_box" && /^personal/i.test(str(x.label)) && x.is_enabled !== false);
  const form: Form = {
    cats: cats.filter((x) => x.is_enabled !== false && x.status !== "inactive").map((x) => ({ id: str(x.category_id ?? x.account_id), name: str(x.category_name || x.account_name) })).filter((x) => x.id && x.name),
    projects: projects.filter((x) => !/^inactive$/i.test(str(x.status))).map((x) => ({ id: str(x.project_id), name: str(x.project_name), customer: str(x.customer_id) })),
    paid: (page.paidthrough_accounts_list ?? []).map((x: any) => ({ id: str(x.account_id ?? x.paid_through_account_id), name: str(x.account_name) })).filter((x: any) => x.id && x.name),
    merchants: merchants.filter((x) => !x.is_blocked).map((x) => ({ id: str(x.merchant_id), name: str(x.merchant_name) })).filter((x) => x.name),
    tags: (page.reporting_tags ?? []).filter((x: any) => x.is_active !== false).map((x: any) => ({ id: str(x.tag_id), name: str(x.tag_name), must: !!x.is_tag_mandatory,
      options: (x.tag_options ?? []).filter((o: any) => o.is_active !== false && !/\(deleted\)\s*$/i.test(str(o.tag_option_name))).map((o: any) => ({ id: str(o.tag_option_id), name: str(o.tag_option_name) })) })),
    personal: pf ? { id: str(pf.customfield_id), hint: str(pf.hint) } : null,
    mustProject: layout.some((x) => /^project$/i.test(str(x.label)) && x.is_mandatory),
  };
  formCache.set(c.org_id, { at: Date.now(), form }); return form;
}
const isFund = (n: string) => /^fund\b/i.test(n);
/* What the app needs for its own form. Names only; staff don't get the list of accounts. */
/* Zoho's dated exchange rates for the currencies this organisation uses: { IQD: [["2026-10-14", 1650], ...] }, newest first, as units for one US dollar. */
const rateCache = new Map<string, { at: number; rates: Record<string, [string, number][]> }>();
/* Zoho keeps six decimals of "dollars for one dinar", so 1,650 comes back as 1,650.17. Take the roundest number that gives exactly what Zoho holds. */
const perUsd = (r: number) => { for (const s of [100, 50, 10, 5, 1]) { const v = Math.round(1 / r / s) * s; if (v && Math.abs(Number((1 / v).toFixed(6)) - r) < 1e-9) return v; } return Number((1 / r).toPrecision(6)); };
async function ratesOf(org: string, c: Conn) {
  const hit = rateCache.get(org); if (hit && Date.now() - hit.at < 3600_000) return hit.rates;
  const st = (await db("GET", `orgs?select=settings&id=${eq(org)}`))[0]?.settings ?? {}, want = new Set(String(st.currencies ?? "IQD").toUpperCase().match(/[A-Z]{3}/g) ?? []), rates: Record<string, [string, number][]> = {};
  const curs = await listAll(c, "/settings/currencies", ["currencies"]); if (str(curs.find((x) => x.is_base_currency)?.currency_code) !== "USD") return {};   // ZIPPY keeps its books in US dollars
  await Promise.all(curs.filter((x) => want.has(str(x.currency_code)) && !x.is_base_currency).slice(0, 5).map(async (x) => {
    const list = ((await zoho(c, "GET", `/settings/currencies/${x.currency_id}/exchangerates`)).exchange_rates ?? []).filter((r: any) => Number(r.rate) > 0).map((r: any) => [str(r.effective_date), perUsd(Number(r.rate))] as [string, number]);
    rates[str(x.currency_code)] = list.sort((a: any, b: any) => b[0].localeCompare(a[0]));
  }));
  rateCache.set(org, { at: Date.now(), rates }); return rates;
}
async function formNames(m: Member) {
  const c = await getConn(m.org_id), f = await formOf(c), rates = await ratesOf(m.org_id, c).catch(() => null), books = m.role === "admin" || m.role === "bookkeeper", fund = f.tags.find((x) => isFund(x.name)), tag = f.tags.find((x) => !isFund(x.name) && x.options.length);
  return { categories: f.cats.map((x) => x.name), projects: f.projects.map((x) => x.name), funds: fund ? fund.options.map((x) => x.name) : [], tag: tag ? { name: tag.name.replace(/\s*\(.*$/, "") || "Tag", options: tag.options.map((x) => x.name) } : null,
    paid: books ? f.paid.map((x) => x.name) : [], merchants: f.merchants.map((x) => x.name), personal: f.personal ? { hint: f.personal.hint } : null, rates };
}
/* The Zoho side of project, fund, tag, paid through, merchant and the personal tick for one line. */
function formPart(f: Form, l: Line) {
  const by = <T extends { name: string }>(a: T[], n?: string) => n ? a.find((x) => norm(x.name) === norm(n)) : undefined, problems: string[] = [], at = `${l.ref} “${l.desc}”`;
  const proj = by(f.projects, l.project), tags: { tag_id: string; tag_option_id: string }[] = [];
  if (l.project && !proj) problems.push(`Project “${l.project}” (${l.ref}) isn't a Zoho project.`); else if (!proj && f.mustProject) problems.push(`${at} has no project.`);
  for (const t of f.tags) { const want = isFund(t.name) ? l.fund : l.tag, o = by(t.options, want), nm = isFund(t.name) ? "fund" : t.name.replace(/\s*\(.*$/, "").toLowerCase();
    if (o) tags.push({ tag_id: t.id, tag_option_id: o.id }); else if (want) problems.push(`“${want}” (${l.ref}) isn't one of Zoho's ${nm} choices.`); else if (t.must) problems.push(`${at} has no ${nm}.`); }
  const paid = l.reimb ? undefined : by(f.paid, l.paid); if (!l.reimb && l.paid && !paid) problems.push(`“${l.paid}” (${l.ref}) isn't one of Zoho's Paid Through accounts.`);
  const mer = by(f.merchants, l.merchant);
  return { problems, tags, head: { ...(proj ? { project_id: proj.id, ...(proj.customer ? { customer_id: proj.customer } : {}) } : {}), ...(paid ? { paid_through_account_id: paid.id } : {}),
    ...(mer ? { merchant_id: mer.id } : l.merchant ? { merchant_name: l.merchant } : {}), ...(f.personal ? { custom_fields: [{ customfield_id: f.personal.id, value: !!l.personal }] } : {}) } };
}
async function lookups(c: Conn) {
  const warnings: string[] = [];
  const safe = async (label: string, f: () => Promise<any[]>) => { try { return await f(); } catch (e) { warnings.push(`Couldn't read ${label} from Zoho (${(e as Error).message}).`); return []; } };
  let curs = await safe("currencies", () => listAll(c, "/settings/currencies", ["currencies"]));
  if (!curs.length) curs = await safe("currencies", () => listAll(c, "/currencies", ["currencies"]));
  const currencies = curs.map((x) => ({ id: String(x.currency_id), code: String(x.currency_code) }));
  return { currencies, warnings };
}

// ---------- actions ----------
type Line = { id: string; date: string; currency: string; amount: number; rate: number; desc: string;
  category: string; merchant: string; project: string; reimb: boolean; ref: string; fund?: string; tag?: string; paid?: string; personal?: boolean };

async function send(m: Member, b: any) {
  const loc = String(b.location_id ?? ""), month = String(b.month ?? ""), grp = b.group === "personal" ? "personal" : "safe";
  if (!/^[0-9a-f-]{36}$/.test(loc) || !/^\d{4}-\d{2}$/.test(month)) throw new Fail("Missing location or month.");
  await needBooks(m, loc);
  const lines: Line[] = Array.isArray(b.lines) ? b.lines : [];
  if (!lines.length) throw new Fail("Nothing to send for this month.");
  if (lines.length > 300) throw new Fail("Too many lines in one send (300 at most).");
  const rep = b.report ?? {};
  const c = await getConn(m.org_id);
  const L = await lookups(c), F = await formOf(c);
  const byName = <T extends { name: string }>(list: T[], name: string) => list.find((x) => norm(x.name) === norm(name));

  // 1. Check everything first, so a send never stops halfway because of a missing category
  const problems: string[] = [], warnings = [...L.warnings];
  const resolved = lines.map((l) => {
    const cur = L.currencies.find((x) => norm(x.code) === norm(l.currency));
    const cat = l.category ? byName(F.cats, l.category) : undefined;
    if (!cur) problems.push(`${l.currency} isn't a currency in your Zoho organisation (Zoho → Settings → Currencies).`);
    if (!l.category) problems.push(`${l.ref} “${l.desc}” has no category.`);
    else if (!cat) problems.push(`Category “${l.category}” (${l.ref}) doesn't match any Zoho category.`);
    const part = formPart(F, l); problems.push(...part.problems);
    return { l, cur, cat, part };
  });
  const uniq = [...new Set(problems)];
  if (uniq.length) return { ok: false, problems: uniq, categories: F.cats.map((x) => x.name) };

  // 2. The month's report (reuse it if it's still there)
  const ids = lines.map((l) => String(l.id));
  const inList = `(${ids.map((i) => `"${i.replace(/["\\]/g, "")}"`).join(",")})`;
  const linked: any[] = await db("GET", `zoho_links?select=entry_id,expense_id,has_receipt&org_id=${eq(m.org_id)}&entry_id=in.${encodeURIComponent(inList)}`);
  const linkMap = new Map(linked.map((x) => [x.entry_id, x]));
  const todo = resolved.filter((r) => !linkMap.has(String(r.l.id)));
  const repKey = `org_id=${eq(m.org_id)}&location_id=${eq(loc)}&month=${eq(month)}&grp=${eq(grp)}`;
  let reportId: string | null = null, reportName = String(rep.name ?? `${month} ${grp}`);
  const known = await db("GET", `zoho_reports?select=report_id,report_name&${repKey}`);
  if (known?.length) {
    try { const d = await zoho(c, "GET", `/expensereports/${known[0].report_id}`); reportId = known[0].report_id;
      const st = norm(d.expense_report?.status);
      if (todo.length && st && !["draft", "rejected", "recalled"].includes(st))
        return { ok: false, problems: [`The Zoho report “${known[0].report_name}” is already ${st}. Recall it in Zoho to add the ${todo.length} new line(s), then send again.`] };
    } catch { reportId = null; } // deleted in Zoho: make a new one
  }
  if (!reportId && todo.length) {
    const d = await zoho(c, "POST", "/expensereports", { report_name: reportName, start_date: rep.start, end_date: rep.end, description: rep.purpose || undefined });
    reportId = String(d.expense_report.report_id);
    await db("POST", "zoho_reports?on_conflict=org_id,location_id,month,grp", { org_id: m.org_id, location_id: loc, month, grp, report_id: reportId, report_name: reportName }, "resolution=merge-duplicates,return=minimal");
  }

  // 3. One Zoho expense per new line, straight into the report
  const created: { id: string; expense_id: string }[] = [];
  let extrasOk = true;
  for (const r of todo) {
    const l = r.l;
    const base: Record<string, unknown> = {
      date: l.date, currency_id: r.cur!.id, is_reimbursable: !!l.reimb, report_id: reportId,
      ...r.part.head,
      line_items: [{ category_id: r.cat!.id, tags: r.part.tags, amount: Math.abs(Number(l.amount)), description: [l.desc, l.merchant && `(${l.merchant})`].filter(Boolean).join(" ") }],
    };
    // Not in Zoho's published list, but accepted by Zoho's finance apps: the month's exchange rate, merchant and ZIPPY's reference.
    const extras = { exchange_rate: l.currency === "USD" ? 1 : Number(l.rate), reference_number: l.ref };
    let d: any;
    try { d = await zoho(c, "POST", "/expenses", extrasOk ? { ...base, ...extras } : base); }
    catch (e) {
      if (!extrasOk || !(e instanceof ZohoError) || e.status >= 500) throw e;
      extrasOk = false; warnings.push(`Zoho wouldn't take the exchange rate or reference number on expenses (${e.message}). Lines went in with Zoho's own exchange rate: check IQD amounts in the report.`);
      d = await zoho(c, "POST", "/expenses", base);
    }
    const exp = (d.expenses ?? [d.expense])[0];
    const eid = String(exp.expense_id);
    if (extrasOk && l.currency !== "USD" && exp.exchange_rate && Math.abs(Number(exp.exchange_rate) - Number(l.rate)) / Number(l.rate) > 0.001)
      warnings.push(`${l.ref}: Zoho used exchange rate ${exp.exchange_rate} instead of ZIPPY's ${Number(l.rate).toPrecision(6)}.`);
    await db("POST", "zoho_links?on_conflict=org_id,entry_id", { org_id: m.org_id, entry_id: String(l.id), expense_id: eid, report_id: reportId }, "resolution=merge-duplicates,return=minimal");
    created.push({ id: String(l.id), expense_id: eid });
  }
  const status: Record<string, { expense_id: string; has_receipt: boolean }> = {};
  linked.forEach((x) => status[x.entry_id] = { expense_id: x.expense_id, has_receipt: x.has_receipt });
  created.forEach((x) => status[x.id] = { expense_id: x.expense_id, has_receipt: false });
  return { ok: true, report_id: reportId, report_name: reportName, created: created.length, already: linked.length, warnings: [...new Set(warnings)], lines: status };
}

// Read-only: what Zoho has now for one month's report, so ZIPPY can compare it line by line.
async function compare(m: Member, b: any) {
  const loc = String(b.location_id ?? ""), month = String(b.month ?? ""), grp = b.group === "personal" ? "personal" : "safe";
  if (!/^[0-9a-f-]{36}$/.test(loc) || !/^\d{4}-\d{2}$/.test(month)) throw new Fail("Missing location or month.");
  await needBooks(m, loc);
  const known = await db("GET", `zoho_reports?select=report_id,report_name&org_id=${eq(m.org_id)}&location_id=${eq(loc)}&month=${eq(month)}&grp=${eq(grp)}`);
  if (!known?.length) return { ok: true, sent: false };
  const c = await getConn(m.org_id);
  let rep: any;
  try { rep = (await zoho(c, "GET", `/expensereports/${known[0].report_id}`)).expense_report ?? {}; }
  catch (e) { if (e instanceof ZohoError && (e.status === 404 || e.code === 1002)) return { ok: true, sent: true, deleted: true, report_name: known[0].report_name }; throw e; }
  const links = await db("GET", `zoho_links?select=entry_id,expense_id,has_receipt&org_id=${eq(m.org_id)}&report_id=${eq(known[0].report_id)}`);
  const n = (v: unknown) => (v === undefined || v === null || v === "" || !isFinite(Number(v)) ? null : Number(v));
  return { ok: true, sent: true, report_id: known[0].report_id, report_name: String(rep.report_name ?? known[0].report_name), status: String(rep.status ?? ""), total: n(rep.total),
    currency: String(rep.currency_code ?? ""), links,
    expenses: (rep.expenses ?? []).map((x: any) => ({ id: String(x.expense_id), date: String(x.date ?? x.expense_date ?? ""), amount: n(x.total ?? x.amount), currency: String(x.currency_code ?? ""),
      base: n(x.bcy_total), category: String(x.category_name ?? ""), desc: String(x.description || x.merchant_name || ""), ref: String(x.reference_number ?? "") })) };
}

// Read-only list of the reports in Zoho. Admins see all the connected login can see; bookkeepers only what ZIPPY sent for their locations.
// ---------- the whole picture: everything Zoho lets this login read ----------
const num0 = (v: unknown) => (v === undefined || v === null || v === "" || !isFinite(Number(v)) ? null : Number(v));
const str = (v: unknown) => (v === undefined || v === null ? "" : String(v));
/* A line whose expense was deleted in Zoho: forget the old link so the next send puts it back. Checked with Zoho first. */
async function again(m: Member, b: any) {
  const loc = str(b.location_id), entry = str(b.entry_id); if (!/^[0-9a-f-]{36}$/.test(loc) || !entry) throw new Fail("Which line?");
  await needBooks(m, loc);
  const rec = await db("GET", `records?select=id&id=${eq(entry)}&location_id=${eq(loc)}`); if (!rec?.length) throw new Fail("That line isn't in this location.", 403);
  const k = await db("GET", `zoho_links?select=expense_id&org_id=${eq(m.org_id)}&entry_id=${eq(entry)}`); if (!k?.length) return { ok: true };
  try { await zoho(await getConn(m.org_id), "GET", `/expenses/${k[0].expense_id}`); throw new Fail("It's still in Zoho, just not on this report. Move it back there, so it isn't sent twice."); }
  catch (e) { if (!(e instanceof ZohoError) || !(e.status === 404 || e.code === 1002)) throw e; }
  await db("DELETE", `zoho_links?org_id=${eq(m.org_id)}&entry_id=${eq(entry)}`, undefined, "return=minimal");
  return { ok: true };
}
const slimExpense = (x: any) => ({ id: str(x.expense_id), report_id: str(x.report_id), date: str(x.date ?? x.expense_date), amount: num0(x.total ?? x.amount), currency: str(x.currency_code), base: num0(x.bcy_total),
  rate: num0(x.exchange_rate), category: str(x.category_name), desc: str(x.description || x.merchant_name), merchant: str(x.merchant_name), ref: str(x.reference_number), status: str(x.status), report: str(x.report_name),
  reimb: !!x.is_reimbursable, by: str(x.created_by_name), receipt: Array.isArray(x.documents) ? x.documents.length > 0 : !!(x.receipt_name || x.receipt_status), policy: !!x.policy_violated, comments: num0(x.comments_count) ?? 0, project: str(x.project_name), paid: str(x.paid_through_account_name),
  fund: str([...(x.tags ?? []), ...(x.line_items ?? []).flatMap((i: any) => i.tags ?? [])].find((g: any) => isFund(str(g.tag_name)))?.tag_option_name), personal: tick((x.custom_fields ?? []).find((g: any) => /^personal/i.test(str(g.label)))) });
const tick = (g: any) => g === undefined ? undefined : /^(true|yes|1)$/i.test(str(g.value_formatted ?? g.value));
const slimReport = (x: any) => ({ id: str(x.report_id), name: str(x.report_name), number: str(x.report_number), status: str(x.status), start: str(x.start_date), end: str(x.end_date), total: num0(x.total), currency: str(x.currency_code),
  reimbursable: num0(x.reimbursable_total), other: num0(x.non_reimbursable_total), to_reimburse: num0(x.amount_to_be_reimbursed), submitted: str(x.submitted_date), approved: str(x.approved_date), reimbursed: str(x.reimbursement_date),
  submitter: str(x.submitter_name || x.created_by_name), approver: str(x.approver_name || x.submitted_to_name), comments: num0(x.comments_count) ?? 0, policy: !!x.policy_violated, uncategorized: num0(x.uncategorized_expense_count) ?? 0 });

async function myReports(m: Member): Promise<any[]> {
  const mine = await db("GET", `zoho_reports?select=report_id,report_name,location_id,month,grp&org_id=${eq(m.org_id)}`);
  if (m.role === "admin") return mine;
  if (m.role !== "bookkeeper") throw new Fail("Only admins and bookkeepers can see Zoho.", 403);
  const locs = new Set((await db("GET", `member_locations?select=location_id&member_id=${eq(m.id)}`)).map((x: any) => x.location_id));
  return mine.filter((x: any) => locs.has(x.location_id));
}
/* Advances and personal reports straight from Zoho, matched to people in ZIPPY by name. Zoho's figures are never changed or copied into the books. */
const ADV_KEYS = ["advances", "advance_payments"];   // Zoho's own docs say advance_payments; it answers with advances
const slimAdvance = (x: any) => ({ id: str(x.advance_payment_id), who: str(x.user_name), date: str(x.date || x.payment_date), amount: num0(x.amount) ?? 0, currency: str(x.currency_code), usd: num0(x.bcy_amount) ?? (str(x.currency_code) === "USD" ? num0(x.amount) : null) ?? 0,
  status: str(x.advance_status || x.status), ref: str(x.reference_number), note: str(x.notes || x.description), account: str(x.account_name), report_id: str(x.report_id), report: str(x.report_name || x.report_number) });
const advCache = new Map<string, { at: number; advances: any[]; reports: any[] }>();
async function advData(org: string, age: number) {
  let hit = advCache.get(org);
  if (!hit || Date.now() - hit.at > age) {
    const c = await getConn(org); await tokenFor(c);
    const [a, r] = await Promise.all([listAll(c, "/advancepayments", ADV_KEYS), listAll(c, "/expensereports", ["expense_reports"])]);
    hit = { at: Date.now(), advances: a.map(slimAdvance).filter((x) => !/draft|reject|void|cancel/i.test(x.status)),
      reports: r.map((x) => ({ id: str(x.report_id), who: str(x.submitter_name || x.user_name || x.created_by_name), name: str(x.report_name), month: str(x.start_date).slice(0, 7), status: str(x.status), spent: num0(x.reimbursable_total) ?? 0, paid_on: str(x.reimbursement_date) })) };
    advCache.set(org, hit);
  }
  return hit;
}
(globalThis as any).zippyAdvances = (org: string, age = 3_000_000) => advData(org, age).catch((e) => { if (e instanceof Fail) return null; throw e; });   // for the hourly look by ZIPPY's own server
async function advancesOf(m: Member, b: any) {
  const hit = await advData(m.org_id, b.fresh ? 15_000 : 300_000);
  const people = await db("GET", `members?select=id,name&org_id=${eq(m.org_id)}`), pid = (w: string) => { const f = people.filter((p: any) => norm(p.name) === norm(w)); return f.length === 1 ? f[0].id : null; };
  const used = new Set(hit.advances.map((x) => x.report_id)), all = m.role === "admin" || m.role === "bookkeeper", mine = (x: any) => all || x.pid === m.id;   // staff see only their own
  return { ok: true, at: new Date(hit.at).toISOString(), advances: hit.advances.map((x) => ({ ...x, pid: pid(x.who) })).filter(mine),
    reports: hit.reports.filter((x) => x.spent > 0 || used.has(x.id)).map((x) => ({ ...x, pid: pid(x.who) })).filter(mine) };
}
async function everything(m: Member) {
  const known = await myReports(m), c = await getConn(m.org_id), all = m.role === "admin", missing: { what: string; why: string }[] = [];
  const get = async (what: string, f: () => Promise<any[]>) => { try { return await f(); } catch (e) { if (e instanceof Fail) throw e; missing.push({ what, why: (e as Error).message }); return []; } };
  await tokenFor(c);   // once, before the calls below run side by side
  const [reports, expenses, cats, curs, customers, projects] = await Promise.all([
    get("reports", () => listAll(c, "/expensereports", ["expense_reports"])), get("expenses", () => listAll(c, "/expenses", ["expenses"])),
    get("categories", () => listAll(c, "/expensecategories", ["expense_accounts", "expense_categories", "categories"])), get("currencies", () => listAll(c, "/settings/currencies", ["currencies"])),
    get("customers", () => customersOf(c)), get("projects", () => listAll(c, "/projects", ["projects"]))]);
  const [advances, trips, users] = all ? await Promise.all([get("advances", () => listAll(c, "/advancepayments", ADV_KEYS)), get("trips", () => listAll(c, "/trips", ["trips"])), get("people", () => listAll(c, "/users", ["users"]))]) : [[], [], []];
  // The reports ZIPPY sent, in full: only a report's own page gives every line with its category.
  const ids = new Set(known.map((x) => str(x.report_id))), detail: any[] = [], queue = [...known].sort((a, b) => str(b.month).localeCompare(str(a.month))).slice(0, 48);
  await Promise.all([0, 1, 2].map(async () => { for (let k = queue.shift(); k; k = queue.shift()) {
    try { const d = (await zoho(c, "GET", `/expensereports/${k.report_id}`)).expense_report ?? {};
      detail.push({ ...slimReport(d), id: str(k.report_id), location_id: k.location_id, month: k.month, grp: k.grp, expenses: (d.expenses ?? []).map(slimExpense) }); }
    catch (e) { if (e instanceof ZohoError && (e.status === 404 || e.code === 1002)) detail.push({ id: str(k.report_id), name: k.report_name, location_id: k.location_id, month: k.month, grp: k.grp, deleted: true, expenses: [] }); else missing.push({ what: `“${k.report_name}”`, why: (e as Error).message }); } } }));
  const links = (await db("GET", `zoho_links?select=entry_id,expense_id,report_id,has_receipt&org_id=${eq(m.org_id)}`)).filter((x: any) => ids.has(str(x.report_id)));
  const mineOnly = (x: any) => all || ids.has(str(x.report_id));
  return { ok: true, at: new Date().toISOString(), org: c.zoho_org_name, app: c.api_domain.replace("www.zohoapis", "expense.zoho"), can_approve: all, missing, links, sent: detail,
    reports: reports.filter(mineOnly).map((x) => ({ ...slimReport(x), zippy: ids.has(str(x.report_id)) })).sort((a, b) => b.start.localeCompare(a.start)),
    expenses: expenses.filter(mineOnly).map(slimExpense).sort((a, b) => b.date.localeCompare(a.date)),
    categories: cats.filter((x) => x.is_enabled !== false && x.status !== "inactive").map((x) => str(x.category_name || x.account_name)).filter(Boolean), currencies: curs.map((x) => ({ code: str(x.currency_code), rate: num0(x.exchange_rate), base: !!x.is_base_currency })),
    customers: customers.map((x) => str(x.customer_name ?? x.contact_name ?? x.display_name)), projects: projects.map((x) => str(x.project_name)),
    advances: advances.map(slimAdvance),
    trips: trips.map((x) => ({ name: str(x.trip_name || x.trip_number), who: str(x.user_name || x.created_by_name), start: str(x.start_date), end: str(x.end_date), status: str(x.status), why: str(x.business_purpose) })),
    users: users.map((x) => ({ name: str(x.name), email: str(x.email), role: str(x.user_role), status: str(x.status), approver: str(x.approves_to_name || x.default_approver_name) })) };
}
const reportId = (b: any) => { const id = str(b.report_id); if (!/^\d{3,30}$/.test(id)) throw new Fail("Which report?"); return id; };
async function canTouch(m: Member, id: string) {
  const mine = await myReports(m);
  if (m.role !== "admin" && !mine.some((x) => str(x.report_id) === id)) throw new Fail("That report isn't from a location you keep the books for.", 403);
}
async function history(m: Member, b: any) {
  const id = reportId(b); await canTouch(m, id); const c = await getConn(m.org_id);
  const d = (await zoho(c, "GET", `/expensereports/${id}`)).expense_report ?? {}; let h: any[] = [];
  try { h = (await zoho(c, "GET", `/expensereports/${id}/approvalhistory`)).approval_history ?? []; } catch (_) { /* some plans don't have it */ }
  return { ok: true, report: slimReport(d), expenses: (d.expenses ?? []).map(slimExpense), advances: (d.advance_payments ?? []).map((x: any) => ({ ref: str(x.reference_number), amount: num0(x.amount), date: str(x.date) })),
    reimbursements: (d.reimbursements ?? []).map((x: any) => ({ ref: str(x.reference_number), amount: num0(x.amount), date: str(x.date) })),
    history: h.map((x) => ({ who: str(x.commented_by || x.approver_name), date: str(x.date), time: str(x.time), status: str(x.approval_status), text: str(x.comments || x.description) })) };
}
/* Work in Zoho from ZIPPY. Every one of these is a button someone pressed and confirmed. */
async function act(m: Member, b: any) {
  const id = reportId(b), what = str(b.what), note = str(b.note).trim().slice(0, 2000);
  await canTouch(m, id);
  if (["approve", "reject"].includes(what) && m.role !== "admin") throw new Fail("Only an admin can approve or reject.", 403);
  if (["reject", "comment"].includes(what) && !note) throw new Fail("Write a short note first.");
  const c = await getConn(m.org_id), p = `/expensereports/${id}`;
  if (what === "submit") await zoho(c, "POST", `${p}/submit`, {});
  else if (what === "recall") await zoho(c, "POST", `${p}/takeback`, { comments: note || "Recalled from ZIPPY" });
  else if (what === "approve") await zoho(c, "POST", `${p}/approve`, {});
  else if (what === "reject") await zoho(c, "POST", `${p}/reject`, { comments: note });
  else if (what === "comment") await zoho(c, "POST", `${p}/comments?comments=${encodeURIComponent(note)}`);
  else throw new Fail("Unknown step.");
  const d = (await zoho(c, "GET", p)).expense_report ?? {};
  return { ok: true, status: str(d.status) };
}
/* Make one Zoho expense match its ZIPPY line. */
async function fix(m: Member, b: any) {
  const loc = str(b.location_id), l = b.line as Line; if (!/^[0-9a-f-]{36}$/.test(loc) || !l?.id) throw new Fail("Which line?");
  await needBooks(m, loc);
  const k = await db("GET", `zoho_links?select=expense_id,report_id&org_id=${eq(m.org_id)}&entry_id=${eq(str(l.id))}`); if (!k?.length) throw new Fail("That line isn't in Zoho yet. Send it first.");
  const own = await db("GET", `zoho_reports?select=report_id&org_id=${eq(m.org_id)}&location_id=${eq(loc)}&report_id=${eq(str(k[0].report_id))}`); if (!own?.length) throw new Fail("That line belongs to another location.", 403);
  const c = await getConn(m.org_id), st = norm((await zoho(c, "GET", `/expensereports/${k[0].report_id}`)).expense_report?.status);
  if (st && !["draft", "rejected", "recalled"].includes(st)) throw new Fail(`The Zoho report is ${st.replace(/_/g, " ")}. Recall it first, then fix the line.`);
  const L = await lookups(c), F = await formOf(c), cur = L.currencies.find((x) => norm(x.code) === norm(l.currency)), cat = F.cats.find((x) => norm(x.name) === norm(l.category));
  if (!cur) throw new Fail(`${l.currency} isn't a currency in Zoho.`); if (!cat) throw new Fail(`“${l.category || "No category"}” doesn't match a Zoho category.`);
  const part = formPart(F, l); if (part.problems.length) throw new Fail(part.problems[0]);
  const x = (await zoho(c, "GET", `/expenses/${k[0].expense_id}`)).expense ?? {}, item = (x.line_items ?? [])[0]; if ((x.line_items ?? []).length > 1) throw new Fail("That Zoho expense was split into several items. Change it in Zoho.");
  await zoho(c, "PUT", `/expenses/${k[0].expense_id}`, { date: l.date, currency_id: cur.id, exchange_rate: l.currency === "USD" ? 1 : Number(l.rate), is_reimbursable: !!l.reimb, reference_number: l.ref, ...part.head,
    line_items: [{ ...(item?.line_item_id ? { line_item_id: item.line_item_id } : {}), category_id: cat.id, tags: part.tags, amount: Math.abs(Number(l.amount)), description: [l.desc, l.merchant && `(${l.merchant})`].filter(Boolean).join(" ") }] });
  return { ok: true };
}

async function attach(m: Member, b: any) {
  const entry = String(b.entry_id ?? ""), loc = String(b.location_id ?? "");
  await needBooks(m, loc);
  const rows = await db("GET", `zoho_links?select=expense_id,has_receipt&org_id=${eq(m.org_id)}&entry_id=${eq(entry)}`);
  if (!rows?.length) throw new Fail("Send this line to Zoho before attaching its receipt.");
  if (rows[0].has_receipt && !b.force) return { ok: true, skipped: true };
  let blob: Blob, name: string;
  if (b.photo_path) {
    const p = String(b.photo_path);
    if (!p.startsWith(`${m.org_id}/${loc}/`) || p.includes("..")) throw new Fail("That photo isn't in this location.", 403);
    const r = await fetch(`${SB_URL}/storage/v1/object/receipts/${p.split("/").map(encodeURIComponent).join("/")}`, { headers: { apikey: SRK, Authorization: `Bearer ${SRK}` } });
    if (!r.ok) throw new Fail("Couldn't read the phone photo from HOH cloud.");
    blob = await r.blob(); name = String(b.filename || p.split("/").pop() || "receipt.jpg");
  } else {
    const mime = String(b.mime || "application/pdf");
    if (!/^(application\/pdf|image\/(jpeg|png))$/.test(mime)) throw new Fail("Receipts must be PDF, JPG or PNG.");
    const bytes = Uint8Array.from(atob(String(b.data ?? "")), (ch) => ch.charCodeAt(0));
    if (!bytes.length || bytes.length > 10_000_000) throw new Fail("Receipt file is empty or too big.");
    blob = new Blob([bytes], { type: mime }); name = String(b.filename || "receipt.pdf");
  }
  const c = await getConn(m.org_id);
  const f = new FormData(); f.append("attachment", blob, name.replace(/[\\/:*?"<>|]+/g, " ").slice(0, 100));
  await zoho(c, "POST", `/expenses/${rows[0].expense_id}/documents`, undefined, f);
  await db("PATCH", `zoho_links?org_id=${eq(m.org_id)}&entry_id=${eq(entry)}`, { has_receipt: true }, "return=minimal");
  return { ok: true };
}

/* A file on the report itself, such as the safe books. Sending again replaces ZIPPY's own earlier copy, found by its exact name. */
async function attachReport(m: Member, b: any) {
  const loc = str(b.location_id), month = str(b.month), grp = b.group === "personal" ? "personal" : "safe"; await needBooks(m, loc);
  const k = await db("GET", `zoho_reports?select=report_id&org_id=${eq(m.org_id)}&location_id=${eq(loc)}&month=${eq(month)}&grp=${eq(grp)}`); if (!k?.length) throw new Fail("Send the report first.");
  const bytes = Uint8Array.from(atob(str(b.data)), (ch) => ch.charCodeAt(0)); if (!bytes.length || bytes.length > 10_000_000) throw new Fail("The file is empty or too big.");
  const c = await getConn(m.org_id), p = `/expensereports/${k[0].report_id}`, name = str(b.filename || "ZIPPY.pdf").replace(/[\\/:*?"<>|]+/g, " ").slice(0, 100);
  const old = ((await zoho(c, "GET", p)).expense_report?.documents ?? []).filter((d: any) => str(d.file_name) === name);
  const f = new FormData(); f.append("attachment", new Blob([bytes], { type: "application/pdf" }), name);
  await zoho(c, "POST", `${p}/documents`, undefined, f);
  for (const d of old) try { await zoho(c, "DELETE", `${p}/documents/${str(d.document_id)}`); } catch (_) { /* an extra copy does no harm */ }
  return { ok: true };
}

async function callback(url: URL) {
  const page = (title: string, msg: string) => new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>` +
    `<body style="font:16px/1.5 system-ui,sans-serif;max-width:460px;margin:15vh auto;padding:0 20px;color:#37352f">` +
    `<div style="font-size:28px">⚡</div><h1 style="font-size:22px;margin:8px 0">${title}</h1><p>${msg}</p></body>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } });
  const err = url.searchParams.get("error");
  if (err) return page("Zoho wasn't connected", `Zoho said: ${err.replace(/[<>&]/g, "")}. Close this tab and try again from ZIPPY.`);
  const code = url.searchParams.get("code") ?? "", state = url.searchParams.get("state") ?? "";
  const st = await db("GET", `zoho_oauth_state?select=*&state=${eq(state)}`);
  await db("DELETE", `zoho_oauth_state?state=${eq(state)}`, undefined, "return=minimal");
  if (!st?.length || Date.now() - new Date(st[0].created_at).getTime() > 30 * 60_000)
    return page("This link has expired", "Close this tab and click Connect Zoho in ZIPPY again.");
  const accounts = (url.searchParams.get("accounts-server") ?? "https://accounts.zoho.com").replace(/\/$/, "");
  if (!ACCOUNTS_RE.test(accounts)) return page("Unexpected Zoho address", "Close this tab and try again.");
  const q = new URLSearchParams({ code, client_id: ZID, client_secret: ZSECRET, redirect_uri: REDIRECT, grant_type: "authorization_code" });
  const r = await fetch(`${accounts}/oauth/v2/token?${q}`, { method: "POST" });
  const t = await r.json().catch(() => ({}));
  if (!t.refresh_token) return page("Zoho wasn't connected", `Zoho didn't give a lasting sign-in (${t.error ?? r.status}). Close this tab and try again.`);
  const api = String(t.api_domain ?? "https://www.zohoapis.com").replace(/\/$/, "");
  if (!API_RE.test(api)) return page("Unexpected Zoho address", "Close this tab and try again.");
  const conn: Conn = { org_id: st[0].org_id, refresh_token: t.refresh_token, access_token: t.access_token,
    access_expires: new Date(Date.now() + 3500_000).toISOString(), accounts_server: accounts, api_domain: api, zoho_org_id: null, zoho_org_name: null };
  try {
    const d = await zoho(conn, "GET", "/organizations");
    const orgs: any[] = d.organizations ?? [];
    const o = orgs.find((x) => x.is_default_org) ?? orgs[0];
    if (o) { conn.zoho_org_id = String(o.organization_id); conn.zoho_org_name = String(o.name ?? o.organization_name ?? ""); }
  } catch (_) { /* keep going; status shows the missing organisation */ }
  await db("POST", "zoho_connection?on_conflict=org_id", { ...conn, connected_by: st[0].member_id, connected_at: new Date().toISOString() }, "resolution=merge-duplicates,return=minimal");
  return page("Zoho is connected", `ZIPPY can now send reports to <b>${(conn.zoho_org_name ?? "your Zoho organisation").replace(/[<>&]/g, "")}</b>. Close this tab and go back to ZIPPY.`);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);
  try {
    if (req.method === "GET" && url.pathname.endsWith("/callback")) return await callback(url);
    if (req.method !== "POST") return json({ error: "Not found" }, 404);
    if (!ZID || !ZSECRET) throw new Fail("The Zoho app keys aren't set in HOH cloud yet (ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET).", 500);
    const b = await req.json().catch(() => ({}));
    const m = await caller(req);
    switch (b.action) {
      case "status": {
        const rows = await db("GET", `zoho_connection?select=zoho_org_name,zoho_org_id,connected_at,connected_by,api_domain&org_id=${eq(m.org_id)}`);
        if (!rows?.length) return json({ connected: false, can_connect: m.role === "admin" });
        const by = rows[0].connected_by ? await db("GET", `members?select=name&id=${eq(rows[0].connected_by)}`) : [];
        return json({ connected: true, can_connect: m.role === "admin", org_name: rows[0].zoho_org_name, org_id: rows[0].zoho_org_id,
          connected_at: rows[0].connected_at, connected_by: by?.[0]?.name ?? "", app_domain: rows[0].api_domain.replace("www.zohoapis", "expense.zoho") });
      }
      case "connect": {
        needAdmin(m);
        const state = [...crypto.getRandomValues(new Uint8Array(24))].map((x) => x.toString(16).padStart(2, "0")).join("");
        await db("POST", "zoho_oauth_state", { state, org_id: m.org_id, member_id: m.id }, "return=minimal");
        const q = new URLSearchParams({ scope: SCOPE, client_id: ZID, response_type: "code", access_type: "offline", prompt: "consent", redirect_uri: REDIRECT, state });
        return json({ url: `https://accounts.zoho.com/oauth/v2/auth?${q}` });
      }
      case "disconnect": {
        needAdmin(m);
        const rows = await db("GET", `zoho_connection?select=refresh_token,accounts_server&org_id=${eq(m.org_id)}`);
        if (rows?.length) await fetch(`${rows[0].accounts_server}/oauth/v2/token/revoke?token=${encodeURIComponent(rows[0].refresh_token)}`, { method: "POST" }).catch(() => {});
        await db("DELETE", `zoho_connection?org_id=${eq(m.org_id)}`, undefined, "return=minimal");
        return json({ ok: true });
      }
      case "form": return json(await formNames(m));   // names only, so anyone signed in may ask
      case "advances": return json(await advancesOf(m, b));
      case "peek": {   // admin, read only: how this organisation's expense form is set up
        needAdmin(m); const c = await getConn(m.org_id), out: Record<string, unknown> = {}; await tokenFor(c);
        for (const p of (Array.isArray(b.paths) ? b.paths : []).slice(0, 12).map(String)) {
          if (!/^\/[a-z0-9_\/?=&.]+$/i.test(p)) continue;
          try { out[p] = await zoho(c, "GET", p); } catch (e) { out[p] = "ERR " + (e as Error).message; }
        }
        return json(out);
      }
      case "lookup": {
        const c = await getConn(m.org_id), F = await formOf(c), L = await lookups(c);   // the same list the pick lists and the sending use
        return json({ categories: F.cats.map((x) => x.name), currencies: L.currencies.map((x) => x.code), projects: F.projects.map((x) => x.name), warnings: L.warnings });
      }
      case "send": return json(await send(m, b));
      case "compare": return json(await compare(m, b));
      case "everything": return json(await everything(m));
      case "history": return json(await history(m, b));
      case "act": return json(await act(m, b));
      case "again": return json(await again(m, b));
      case "fix": return json(await fix(m, b));
      case "attach": return json(await attach(m, b));
      case "attach_report": return json(await attachReport(m, b));
      default: throw new Fail("Unknown action.");
    }
  } catch (e) {
    if (e instanceof Fail) return json({ error: e.message }, e.status);
    if (e instanceof ZohoError) return json({ error: `Zoho: ${e.message}` }, 502);
    console.error(e);
    return json({ error: `Something went wrong: ${(e as Error).message}` }, 500);
  }
});
