// Sudoku on Stream: supporter unlocks (sudoku.tavernworks.dev).
//
// Runs on the Yoga laptop like the Tavernworks bots (bot-host/setup.sh in the
// tavernworks repo). The game and the site stay static; this small server only
// handles what can't be public:
//
//   - "Sign in with Twitch" (read-only: the viewer's name and whether they
//     subscribe to the owner's channel; nothing is ever posted)
//   - who has which unlock: the owner has everything, subscribers get the
//     downloads and the bonus themes, and buyers get what they paid for
//   - the downloads (/download/*.zip), built from this repo's own files, so
//     the zips no longer sit in the public site repo
//   - the bonus themes' stylesheet (/themes.css), only for those who have
//     them, so they can't be switched on from the public CSS
//   - buying an unlock with Stripe (optional): a signed-in viewer pays on
//     Stripe's own checkout page, and Stripe's webhook records the unlock for
//     that Twitch account. Card details never touch this server.
//
// Settings come from the environment (/etc/tavernworks/sudoku.env on the Yoga,
// made from .env.example). Secrets never go in the repo.
import { DatabaseSync } from "node:sqlite";
import { makeZip, type ZipEntry } from "./server/zip.ts";

const env = (k: string, d = "") => (Deno.env.get(k) ?? d).trim();
const PORT = Number(env("PORT", "8805"));
const PUBLIC_URL = env("PUBLIC_URL", "https://sudoku.tavernworks.dev").replace(/\/+$/, "");
const SITE_URL = env("SITE_URL", "https://tavernworks.dev").replace(/\/+$/, "");
const CLIENT_ID = env("TWITCH_CLIENT_ID");
const CLIENT_SECRET = env("TWITCH_CLIENT_SECRET");
const SESSION_SECRET = env("SESSION_SECRET");
const OWNER_LOGIN = env("OWNER_LOGIN", "stonedsheamus").toLowerCase();
// Extra logins with full access, comma-separated (optional).
const FULL_ACCESS = new Set([OWNER_LOGIN, ...env("FULL_ACCESS_LOGINS").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean)]);
// Pages allowed to ask "what's unlocked?" with the viewer's sign-in cookie.
const ALLOWED_ORIGINS = new Set([SITE_URL, PUBLIC_URL, ...env("ALLOWED_ORIGINS").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean)]);
// What a subscription to the owner's channel unlocks: "download,cosmetics" (default), or just one of them.
const SUB_UNLOCKS = new Set(env("SUB_UNLOCKS", "download,cosmetics").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean));
const DB_PATH = env("DB_PATH", "./data/sudoku.sqlite");
// Stripe (optional; leave empty to sell nothing). The secret key and webhook secret come
// from the Stripe dashboard; each price is a one-time Price made there ("price_...").
const STRIPE_SECRET_KEY = env("STRIPE_SECRET_KEY");
const STRIPE_WEBHOOK_SECRET = env("STRIPE_WEBHOOK_SECRET");
const STRIPE_PRICES: Record<string, string> = { download: env("STRIPE_PRICE_DOWNLOAD"), cosmetics: env("STRIPE_PRICE_COSMETICS") };
// Managed Payments: Stripe is the merchant of record and handles sales tax and VAT (an extra
// 3.5% a sale). Needs it turned on in the Stripe account and a tax code on each product.
const STRIPE_MANAGED = /^(1|true|yes|on)$/i.test(env("STRIPE_MANAGED_PAYMENTS"));
// Managed Payments needs API version 2025-03-31.basil or later; pinning it keeps responses steady.
const STRIPE_VERSION = "2025-03-31.basil";
const SUB_RECHECK_MS = 60 * 60 * 1000; // a subscription is re-checked with Twitch at most once an hour
const SESSION_DAYS = 30;

const ROOT = new URL(".", import.meta.url);
const enc = new TextEncoder();

type Item = "download" | "cosmetics";
const ITEMS: Item[] = ["download", "cosmetics"];

// ---------- Storage ----------
if (DB_PATH !== ":memory:") {
  const dir = DB_PATH.replace(/[^/]*$/, "");
  if (dir) await Deno.mkdir(dir, { recursive: true }).catch(() => {});
}
const db = new DatabaseSync(DB_PATH);
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, login TEXT NOT NULL, display TEXT NOT NULL,
    refresh TEXT, sub INTEGER NOT NULL DEFAULT 0, sub_checked INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL, last_seen INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS grants (
    user_id TEXT NOT NULL, item TEXT NOT NULL, source TEXT NOT NULL, created INTEGER NOT NULL,
    PRIMARY KEY (user_id, item)
  );
  CREATE TABLE IF NOT EXISTS payments (
    session_id TEXT PRIMARY KEY, payment_intent TEXT, user_id TEXT NOT NULL, item TEXT NOT NULL,
    amount INTEGER, currency TEXT, status TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL
  );
`);

interface User { id: string; login: string; display: string; refresh: string | null; sub: number; sub_checked: number }
const getUser = (id: string) => db.prepare("SELECT id, login, display, refresh, sub, sub_checked FROM users WHERE id = ?").get(id) as User | undefined;
const userGrants = (id: string) => new Set((db.prepare("SELECT item FROM grants WHERE user_id = ?").all(id) as { item: string }[]).map((r) => r.item));

// ---------- Signing (sessions, stream keys, OAuth state) ----------
let hmacKey: CryptoKey | null = null;
async function sign(data: string): Promise<string> {
  hmacKey ??= await crypto.subtle.importKey("raw", enc.encode(SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, enc.encode(data)));
  return b64url(sig);
}
function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function seal(obj: unknown): Promise<string> {
  const body = b64url(enc.encode(JSON.stringify(obj)));
  return `${body}.${await sign("v1." + body)}`;
}
async function unseal<T>(token: string | null | undefined): Promise<T | null> {
  if (!token) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig || !sameText(sig, await sign("v1." + body))) return null;
  try {
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(body.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)))) as T;
  } catch {
    return null;
  }
}
// A stream key lets an OBS Browser Source (no sign-in) or a downloaded copy load the
// bonus themes: "<twitch user id>.<signature>". It only works for that account's own
// channel (or solo play), and only while that account has the themes.
async function streamKey(userId: string): Promise<string> {
  return `${userId}.${(await sign("key." + userId)).slice(0, 22)}`;
}
async function keyUser(key: string | null): Promise<string | null> {
  if (!key) return null;
  const [id, sig] = key.split(".");
  if (!id || !sig || !/^\d+$/.test(id)) return null;
  return sameText(sig, (await sign("key." + id)).slice(0, 22)) ? id : null;
}

// ---------- Twitch ----------
async function twitchToken(params: Record<string, string>) {
  const r = await fetch("https://id.twitch.tv/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, ...params }),
  });
  if (!r.ok) throw new Error(`token ${r.status}`);
  return await r.json() as { access_token: string; refresh_token?: string; expires_in: number };
}
async function helix(path: string, token: string) {
  return await fetch(`https://api.twitch.tv/helix/${path}`, { headers: { "Client-Id": CLIENT_ID, Authorization: `Bearer ${token}` } });
}
let ownerId: string | null = null;
async function getOwnerId(userToken: string): Promise<string | null> {
  if (ownerId) return ownerId;
  const r = await helix(`users?login=${encodeURIComponent(OWNER_LOGIN)}`, userToken);
  if (!r.ok) return null;
  ownerId = ((await r.json()).data?.[0]?.id as string) ?? null;
  return ownerId;
}
// Asks Twitch whether the viewer subscribes to the owner's channel. Needs the viewer's
// own token with user:read:subscriptions: 200 = subscribed, 404 = not.
async function checkSub(userId: string, token: string): Promise<boolean | null> {
  const bid = await getOwnerId(token);
  if (!bid) return null;
  if (bid === userId) return false;
  const r = await helix(`subscriptions/user?broadcaster_id=${bid}&user_id=${userId}`, token);
  if (r.status === 200) return true;
  if (r.status === 404) return false;
  return null;
}
async function refreshSub(u: User): Promise<User> {
  if (Date.now() - u.sub_checked < SUB_RECHECK_MS || !u.refresh) return u;
  try {
    const t = await twitchToken({ grant_type: "refresh_token", refresh_token: u.refresh });
    const sub = await checkSub(u.id, t.access_token);
    const refresh = t.refresh_token ?? u.refresh;
    if (sub === null) {
      db.prepare("UPDATE users SET refresh = ? WHERE id = ?").run(refresh, u.id);
      return { ...u, refresh };
    }
    db.prepare("UPDATE users SET refresh = ?, sub = ?, sub_checked = ? WHERE id = ?").run(refresh, sub ? 1 : 0, Date.now(), u.id);
    return { ...u, refresh, sub: sub ? 1 : 0, sub_checked: Date.now() };
  } catch {
    // The viewer took the app's access away, or Twitch is down: keep the last answer for now,
    // but a revoked sign-in loses the subscriber unlock until they sign in again.
    return u;
  }
}

// ---------- Stripe ----------
const ITEM_NAMES: Record<Item, string> = { download: "the downloads", cosmetics: "the bonus themes" };
const canBuy = (item: Item) => !!STRIPE_SECRET_KEY && !!STRIPE_WEBHOOK_SECRET && !!STRIPE_PRICES[item];
async function stripe(path: string, form?: Record<string, string>) {
  const r = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: form ? "POST" : "GET",
    headers: { Authorization: `Bearer ${STRIPE_SECRET_KEY}`, "Stripe-Version": STRIPE_VERSION, ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    body: form ? new URLSearchParams(form) : undefined,
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`stripe ${path}: ${r.status} ${j?.error?.message ?? ""}`);
  return j;
}
// Prices shown on the unlock page, read from Stripe and kept for ten minutes.
const priceCache = new Map<string, { label: string; at: number }>();
async function priceLabel(item: Item): Promise<string> {
  const id = STRIPE_PRICES[item];
  const hit = priceCache.get(id);
  if (hit && Date.now() - hit.at < 600_000) return hit.label;
  try {
    const p = await stripe(`prices/${encodeURIComponent(id)}`);
    const label = new Intl.NumberFormat("en-US", { style: "currency", currency: String(p.currency).toUpperCase() }).format(p.unit_amount / 100);
    priceCache.set(id, { label, at: Date.now() });
    return label;
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    return "";
  }
}
// Stripe signs each webhook: header "t=<time>,v1=<hex hmac of '<time>.<body>'>".
async function stripeSigned(body: string, header: string | null): Promise<boolean> {
  if (!header || !STRIPE_WEBHOOK_SECRET) return false;
  const parts = header.split(",").map((p) => p.split("=") as [string, string]);
  const t = parts.find(([k]) => k === "t")?.[1];
  const sigs = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const k = await crypto.subtle.importKey("raw", enc.encode(STRIPE_WEBHOOK_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(`${t}.${body}`)));
  const hex = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  return sigs.some((s) => sameText(s, hex));
}
// A paid checkout unlocks its item; a refund or a dispute locks it again. Each event may
// arrive more than once, so every step is safe to repeat.
function stripeEvent(ev: { type: string; data: { object: Record<string, unknown> } }) {
  const o = ev.data.object;
  const now = Date.now();
  if (ev.type === "checkout.session.completed" || ev.type === "checkout.session.async_payment_succeeded" || ev.type === "checkout.session.async_payment_failed") {
    const sid = String(o.id), user = String(o.client_reference_id ?? ""), item = String((o.metadata as Record<string, string>)?.item ?? "");
    if (!/^\d+$/.test(user) || !ITEMS.includes(item as Item)) return;
    const paid = o.payment_status === "paid";
    const status = paid ? "paid" : ev.type.endsWith("failed") ? "failed" : "pending";
    db.prepare(`INSERT INTO payments (session_id, payment_intent, user_id, item, amount, currency, status, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET payment_intent = excluded.payment_intent, status = CASE WHEN payments.status IN ('refunded','disputed') THEN payments.status ELSE excluded.status END, updated = excluded.updated`)
      .run(sid, o.payment_intent ? String(o.payment_intent) : null, user, item, Number(o.amount_total ?? 0), String(o.currency ?? ""), status, now, now);
    const row = db.prepare("SELECT status FROM payments WHERE session_id = ?").get(sid) as { status: string };
    if (row.status === "paid") db.prepare("INSERT OR IGNORE INTO grants (user_id, item, source, created) VALUES (?, ?, ?, ?)").run(user, item, "stripe:" + sid, now);
  } else if ((ev.type === "charge.refunded" && o.refunded === true) || ev.type === "charge.dispute.created") {
    const pi = String(o.payment_intent ?? "");
    if (!pi) return;
    const status = ev.type === "charge.refunded" ? "refunded" : "disputed";
    for (const p of db.prepare("SELECT session_id FROM payments WHERE payment_intent = ?").all(pi) as { session_id: string }[]) {
      db.prepare("UPDATE payments SET status = ?, updated = ? WHERE session_id = ?").run(status, now, p.session_id);
      db.prepare("DELETE FROM grants WHERE source = ?").run("stripe:" + p.session_id);
    }
  }
}

// ---------- Who has what ----------
interface Access { download: boolean; cosmetics: boolean; owner: boolean; sub: boolean }
async function accessFor(id: string): Promise<{ user: User; access: Access } | null> {
  let u = getUser(id);
  if (!u) return null;
  const owner = FULL_ACCESS.has(u.login.toLowerCase());
  if (!owner) u = await refreshSub(u);
  const g = userGrants(u.id);
  const sub = !!u.sub;
  const has = (item: Item) => owner || g.has(item) || (sub && SUB_UNLOCKS.has(item));
  return { user: u, access: { download: has("download"), cosmetics: has("cosmetics"), owner, sub } };
}

// ---------- HTTP helpers ----------
function cookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
const SESSION_COOKIE = "sos_session";
const STATE_COOKIE = "sos_state";
function setCookie(name: string, value: string, maxAge: number): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}
async function sessionUser(req: Request): Promise<string | null> {
  const s = await unseal<{ id: string; exp: number }>(cookies(req)[SESSION_COOKIE]);
  return s && s.exp > Date.now() ? s.id : null;
}
function cors(req: Request, h: Headers) {
  const origin = req.headers.get("origin");
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    h.set("Access-Control-Allow-Origin", origin);
    h.set("Access-Control-Allow-Credentials", "true");
  } else {
    // Anywhere else (an OBS source opened from a downloaded copy, file://): answers to a
    // stream key only, never with the sign-in cookie.
    h.set("Access-Control-Allow-Origin", "*");
  }
  h.set("Vary", "Origin");
}
function json(req: Request, data: unknown, status = 200): Response {
  const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  cors(req, h);
  return new Response(JSON.stringify(data), { status, headers: h });
}
function redirect(to: string, extra: [string, string][] = [], status = 302): Response {
  const h = new Headers({ Location: to, "Cache-Control": "no-store" });
  for (const [k, v] of extra) h.append(k, v);
  return new Response(null, { status, headers: h });
}
// Only send people back to our own pages after signing in.
function safeReturn(raw: string | null): string {
  if (!raw) return PUBLIC_URL + "/";
  try {
    const u = new URL(raw, PUBLIC_URL);
    return ALLOWED_ORIGINS.has(u.origin) ? u.href : PUBLIC_URL + "/";
  } catch {
    return PUBLIC_URL + "/";
  }
}
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

// ---------- The downloads ----------
// Mirrors tools/package.sh: the stream version, and the solo-only offline copy.
const STREAM_FILES = ["index.html", "Play Sudoku.html", "control.html", "css", "js", "README.md", "START HERE.txt", "VERSION"];
const TW_SCRIPT = '<script src="js/twitch.js"></script>';

async function readTree(rel: string, into: string, out: ZipEntry[]) {
  const url = new URL(rel, ROOT);
  const st = await Deno.stat(url);
  if (st.isDirectory) {
    const names: string[] = [];
    for await (const e of Deno.readDir(url)) names.push(e.name);
    for (const n of names.sort()) await readTree(`${rel}/${n}`, `${into}/${n}`, out);
  } else {
    out.push({ name: into, data: await Deno.readFile(url) });
  }
}
// Someone who has the bonus themes when they download gets them inside the copy, so they work
// with no internet (the offline copy never asks the server) and in solo play from disk.
const STYLE_LINK = '<link rel="stylesheet" href="css/style.css">';
const BONUS_LINK = STYLE_LINK + '\n  <link rel="stylesheet" href="css/bonus-themes.css" id="bonus-themes">\n  <script>window.SUDOKU_BONUS_THEMES = true;</script>';
const zipCache = new Map<string, { version: string; data: Uint8Array<ArrayBuffer> }>();
async function buildZip(kind: "stream" | "offline", themes = false): Promise<{ name: string; data: Uint8Array<ArrayBuffer> }> {
  const version = (await Deno.readTextFile(new URL("VERSION", ROOT))).trim();
  const cacheKey = kind + (themes ? "+themes" : "");
  const cached = zipCache.get(cacheKey);
  const name = kind === "stream" ? "sudoku-on-stream" : "sudoku-offline";
  if (cached && cached.version === version) return { name, data: cached.data };
  const entries: ZipEntry[] = [];
  if (kind === "stream") {
    for (const f of STREAM_FILES) await readTree(f, `${name}/${f}`, entries);
  } else {
    const index = await Deno.readTextFile(new URL("index.html", ROOT));
    if (!index.includes(TW_SCRIPT)) throw new Error("index.html no longer loads js/twitch.js the expected way");
    entries.push({ name: `${name}/index.html`, data: enc.encode(index.replace(TW_SCRIPT, "<script>window.SUDOKU_SOLO_ONLY = true;</script>")) });
    for (const f of ["Play Sudoku.html", "css", "VERSION", "js/sudoku.js", "js/game.js"]) await readTree(f, `${name}/${f}`, entries);
    entries.push({ name: `${name}/READ ME.txt`, data: await Deno.readFile(new URL("tools/offline-readme.txt", ROOT)) });
  }
  if (themes) {
    const idx = entries.find((e) => e.name === `${name}/index.html`)!;
    const html = new TextDecoder().decode(idx.data);
    if (!html.includes(STYLE_LINK)) throw new Error("index.html no longer loads css/style.css the expected way");
    idx.data = enc.encode(html.replace(STYLE_LINK, BONUS_LINK));
    entries.push({ name: `${name}/css/bonus-themes.css`, data: await Deno.readFile(new URL("server/bonus-themes.css", ROOT)) });
  }
  const data = makeZip(entries);
  zipCache.set(cacheKey, { version, data });
  return { name, data };
}

// ---------- The unlock page (sudoku.tavernworks.dev) ----------
async function page(req: Request): Promise<Response> {
  const id = await sessionUser(req);
  const a = id ? await accessFor(id) : null;
  const notice = new URL(req.url).searchParams.get("m");
  const t = await Deno.readTextFile(new URL("server/unlock.html", ROOT));
  let who = "";
  if (a) {
    const yes = (b: boolean) => (b ? '<b class="yes">Unlocked</b>' : '<b class="no">Locked</b>');
    const key = a.access.cosmetics ? await streamKey(a.user.id) : "";
    who = `
      <p class="signed">Signed in as <b>${esc(a.user.display)}</b>${a.access.owner ? " · full access" : a.access.sub ? ` · subscribed to ${esc(OWNER_LOGIN)}` : ""}. <a href="/auth/logout">Sign out</a></p>
      <ul class="have">
        <li><span>Downloads</span>${yes(a.access.download)}</li>
        <li><span>Bonus themes</span>${yes(a.access.cosmetics)}</li>
      </ul>
      ${await buyButtons(a.access)}
      ${a.access.download ? `<div class="dl">
        <a class="btn" href="/download/sudoku-on-stream.zip">Download the stream version</a>
        <a class="btn ghost" href="/download/sudoku-offline.zip">Download the solo, offline copy</a>
      </div>` : ""}
      ${key ? `<div class="key">
        <h2>Your stream key</h2>
        <p>The bonus themes work in OBS (no sign-in there) and in a downloaded copy with this key. The setup screen at <a href="${SITE_URL}/sudoku/play/">tavernworks.dev/sudoku/play</a> adds it to your Browser Source link for you while you're signed in. It only works for your own channel, so keep it to yourself anyway.</p>
        <input readonly value="${esc(key)}" onclick="this.select()">
      </div>` : ""}`;
  } else {
    who = `<p><a class="btn twitch" href="/auth/login">Sign in with Twitch</a></p>
      <p class="small">Signing in only reads your Twitch name and whether you subscribe to ${esc(OWNER_LOGIN)}. Nothing is posted, and you can sign out any time.</p>`;
  }
  const msg = notice === "locked" ? `<p class="notice">That download is locked for this account. See below for how to unlock it.</p>`
    : notice === "error" ? `<p class="notice">Twitch sign-in didn't finish. Please try again.</p>`
    : notice === "paid" ? `<p class="notice good">Thanks for supporting the game! Your unlock shows here as soon as Stripe confirms the payment, usually within a few seconds. Refresh if it isn't there yet.</p>`
    : notice === "buyerror" ? `<p class="notice">Checkout couldn't start just now. Nothing was charged. Please try again in a bit.</p>` : "";
  const buyHow = (["download", "cosmetics"] as Item[]).some(canBuy)
    ? `<p><b>Not subscribed?</b> Sign in above and you can buy either one once, on Stripe's checkout page. It stays unlocked for that Twitch account.</p>` : "";
  const html = t.replace("{{who}}", msg + who).replaceAll("{{owner}}", esc(OWNER_LOGIN)).replaceAll("{{site}}", SITE_URL).replace("<!--buy-how-->", buyHow);
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

async function buyButtons(access: Access): Promise<string> {
  const rows: string[] = [];
  for (const item of ITEMS) {
    if (access[item] || !canBuy(item)) continue;
    const price = await priceLabel(item);
    rows.push(`<form method="post" action="/buy/${item}"><button class="btn" type="submit">Buy ${ITEM_NAMES[item]}${price ? ` · ${esc(price)}` : ""}</button></form>`);
  }
  return rows.length ? `<div class="buy">${rows.join("")}<p class="small">One-time payment on Stripe's checkout page, unlocked for this Twitch account for good. Card details go to Stripe, never to this site.</p></div>` : "";
}

// ---------- Routes ----------
async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;

  if (req.method === "OPTIONS") {
    const h = new Headers({ "Access-Control-Allow-Methods": "GET", "Access-Control-Max-Age": "600" });
    cors(req, h);
    return new Response(null, { status: 204, headers: h });
  }
  if (path === "/health") return new Response("ok");
  if (!CLIENT_ID || !CLIENT_SECRET || SESSION_SECRET.length < 32) {
    return new Response("Sudoku unlocks aren't set up yet (Twitch app or SESSION_SECRET missing).", { status: 503 });
  }

  if (path === "/" || path === "/index.html") return await page(req);

  // Buying an unlock: a form on the unlock page posts here; the viewer goes to Stripe's checkout.
  const buy = path.match(/^\/buy\/(download|cosmetics)$/);
  if (buy) {
    const item = buy[1] as Item;
    if (req.method !== "POST") return redirect(PUBLIC_URL + "/");
    const origin = req.headers.get("origin");
    if (origin && origin !== PUBLIC_URL) return new Response("Forbidden", { status: 403 });
    const id = await sessionUser(req);
    if (!id) return redirect(`${PUBLIC_URL}/auth/login`, [], 303);
    const a = await accessFor(id);
    if (!a || a.access[item] || !canBuy(item)) return redirect(PUBLIC_URL + "/", [], 303);
    try {
      const s = await stripe("checkout/sessions", {
        mode: "payment",
        "line_items[0][price]": STRIPE_PRICES[item],
        "line_items[0][quantity]": "1",
        client_reference_id: a.user.id,
        "metadata[item]": item,
        "metadata[twitch_login]": a.user.login,
        "payment_intent_data[metadata][item]": item,
        "payment_intent_data[metadata][twitch_login]": a.user.login,
        success_url: `${PUBLIC_URL}/?m=paid`,
        cancel_url: `${PUBLIC_URL}/`,
        ...(STRIPE_MANAGED ? { "managed_payments[enabled]": "true" } : {}),
      });
      return redirect(String(s.url), [], 303);
    } catch (e) {
      console.error("checkout failed:", e instanceof Error ? e.message : e);
      return redirect(PUBLIC_URL + "/?m=buyerror", [], 303);
    }
  }

  // Stripe tells us about payments here (signed, so nobody else can fake one).
  if (path === "/stripe/webhook") {
    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const body = await req.text();
    if (!(await stripeSigned(body, req.headers.get("stripe-signature")))) return new Response("Bad signature", { status: 400 });
    try {
      stripeEvent(JSON.parse(body));
    } catch (e) {
      console.error("webhook failed:", e instanceof Error ? e.message : e);
      return new Response("Error", { status: 500 });
    }
    return new Response("ok");
  }

  if (path === "/auth/login") {
    const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const state = await seal({ n: nonce, r: safeReturn(url.searchParams.get("return")), exp: Date.now() + 10 * 60 * 1000 });
    const to = new URL("https://id.twitch.tv/oauth2/authorize");
    to.search = new URLSearchParams({
      client_id: CLIENT_ID, redirect_uri: `${PUBLIC_URL}/auth/callback`, response_type: "code",
      scope: "user:read:subscriptions", state,
    }).toString();
    return redirect(to.href, [["Set-Cookie", setCookie(STATE_COOKIE, nonce, 600)]]);
  }

  if (path === "/auth/callback") {
    const state = await unseal<{ n: string; r: string; exp: number }>(url.searchParams.get("state"));
    const code = url.searchParams.get("code");
    const clearState: [string, string] = ["Set-Cookie", setCookie(STATE_COOKIE, "", 0)];
    if (!state || state.exp < Date.now() || state.n !== cookies(req)[STATE_COOKIE] || !code) return redirect(PUBLIC_URL + "/?m=error", [clearState]);
    try {
      const t = await twitchToken({ grant_type: "authorization_code", code, redirect_uri: `${PUBLIC_URL}/auth/callback` });
      const r = await helix("users", t.access_token);
      const me = (await r.json()).data?.[0] as { id: string; login: string; display_name: string } | undefined;
      if (!me) throw new Error("no user");
      const sub = (await checkSub(me.id, t.access_token)) ?? false;
      const now = Date.now();
      db.prepare(`INSERT INTO users (id, login, display, refresh, sub, sub_checked, created, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET login = excluded.login, display = excluded.display, refresh = excluded.refresh,
        sub = excluded.sub, sub_checked = excluded.sub_checked, last_seen = excluded.last_seen`)
        .run(me.id, me.login, me.display_name || me.login, t.refresh_token ?? null, sub ? 1 : 0, now, now, now);
      const session = await seal({ id: me.id, exp: now + SESSION_DAYS * 86400_000 });
      return redirect(state.r, [clearState, ["Set-Cookie", setCookie(SESSION_COOKIE, session, SESSION_DAYS * 86400)]]);
    } catch (e) {
      console.error("sign-in failed:", e instanceof Error ? e.message : e);
      return redirect(PUBLIC_URL + "/?m=error", [clearState]);
    }
  }

  if (path === "/auth/logout") {
    return redirect(safeReturn(url.searchParams.get("return")), [["Set-Cookie", setCookie(SESSION_COOKIE, "", 0)]]);
  }

  // What's unlocked: by sign-in cookie (the hosted game and site), or by stream key (OBS, a downloaded copy).
  if (path === "/api/me") {
    const origin = req.headers.get("origin");
    const byCookie = !origin || ALLOWED_ORIGINS.has(origin) ? await sessionUser(req) : null;
    const byKey = await keyUser(url.searchParams.get("key"));
    const id = byCookie ?? byKey;
    const a = id ? await accessFor(id) : null;
    const channel = (url.searchParams.get("channel") ?? "").toLowerCase();
    // A key only unlocks themes on its own account's channel (or with no channel: solo play).
    const keyOk = !!a && (byCookie === id || !channel || channel === a.user.login.toLowerCase());
    return json(req, {
      signedIn: !!byCookie && !!a,
      login: a?.user.login ?? null,
      name: a?.user.display ?? null,
      owner: a?.access.owner ?? false,
      sub: a?.access.sub ?? false,
      download: !!a && keyOk && a.access.download,
      cosmetics: !!a && keyOk && a.access.cosmetics,
      key: a && keyOk && a.access.cosmetics ? await streamKey(a.user.id) : null,
      unlockUrl: `${PUBLIC_URL}/`,
      ownerLogin: OWNER_LOGIN,
    });
  }

  // The bonus themes. Loaded by the game as a stylesheet: same-site cookie or stream key.
  if (path === "/themes.css") {
    const id = (await sessionUser(req)) ?? (await keyUser(url.searchParams.get("key")));
    const a = id ? await accessFor(id) : null;
    const h = new Headers({ "Content-Type": "text/css; charset=utf-8", "Cache-Control": "private, no-store" });
    cors(req, h);
    if (!a || !a.access.cosmetics) return new Response("/* bonus themes are locked */", { status: 403, headers: h });
    return new Response(await Deno.readTextFile(new URL("server/bonus-themes.css", ROOT)), { headers: h });
  }

  const dl = path.match(/^\/download\/(sudoku-on-stream|sudoku-offline)\.zip$/);
  if (dl) {
    const id = await sessionUser(req);
    if (!id) return redirect(`${PUBLIC_URL}/auth/login?return=${encodeURIComponent(PUBLIC_URL + path)}`);
    const a = await accessFor(id);
    if (!a?.access.download) return redirect(PUBLIC_URL + "/?m=locked");
    const z = await buildZip(dl[1] === "sudoku-on-stream" ? "stream" : "offline", a.access.cosmetics);
    return new Response(z.data, {
      headers: { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="${z.name}.zip"`, "Cache-Control": "private, no-store" },
    });
  }

  if (path === "/unlock.css") {
    return new Response(await Deno.readTextFile(new URL("server/unlock.css", ROOT)), { headers: { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "public, max-age=300" } });
  }

  return new Response("Not found", { status: 404 });
}

if (import.meta.main) {
  Deno.serve({ port: PORT, hostname: "127.0.0.1" }, async (req) => {
    try {
      return await handle(req);
    } catch (e) {
      console.error(e);
      return new Response("Something went wrong", { status: 500 });
    }
  });
}

export { buildZip, handle, ITEMS, keyUser, streamKey };
