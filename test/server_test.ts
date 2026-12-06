// deno test --allow-env --allow-read --allow-write --allow-run=unzip test/server_test.ts
// Twitch is faked, so this needs no network.
Deno.env.set("DB_PATH", ":memory:");
Deno.env.set("TWITCH_CLIENT_ID", "cid");
Deno.env.set("TWITCH_CLIENT_SECRET", "csecret");
Deno.env.set("SESSION_SECRET", "x".repeat(64));
Deno.env.set("OWNER_LOGIN", "stonedsheamus");
Deno.env.set("STRIPE_SECRET_KEY", "sk_test_fake");
Deno.env.set("STRIPE_WEBHOOK_SECRET", "whsec_fake");
Deno.env.set("STRIPE_PRICE_DOWNLOAD", "price_dl");
Deno.env.set("STRIPE_PRICE_COSMETICS", "price_th");
Deno.env.set("STRIPE_MANAGED_PAYMENTS", "true");

// Fake Twitch: viewer 111 "subbie" subscribes, 222 "plain" doesn't, 999 is the owner.
const USERS: Record<string, { id: string; login: string; display_name: string }> = {
  "code-sub": { id: "111", login: "subbie", display_name: "Subbie" },
  "code-plain": { id: "222", login: "plain", display_name: "Plain" },
  "code-owner": { id: "999", login: "stonedsheamus", display_name: "StonedSheamus" },
};
let lastToken = "";
let lastCheckout = new URLSearchParams();
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.href.startsWith("https://id.twitch.tv/oauth2/token")) {
    const p = new URLSearchParams(String(init?.body));
    const code = p.get("code") ?? "";
    lastToken = code;
    return Response.json({ access_token: "tok-" + code, refresh_token: "ref-" + code, expires_in: 3600 });
  }
  if (url.hostname === "api.twitch.tv") {
    const tok = new Headers(init?.headers).get("Authorization")!.replace("Bearer tok-", "");
    if (url.pathname === "/helix/users" && url.searchParams.get("login")) return Response.json({ data: [{ id: "999", login: "stonedsheamus" }] });
    if (url.pathname === "/helix/users") return Response.json({ data: [USERS[tok]] });
    if (url.pathname === "/helix/subscriptions/user") {
      return url.searchParams.get("user_id") === "111" ? Response.json({ data: [{ tier: "1000" }] }) : new Response("{}", { status: 404 });
    }
  }
  if (url.hostname === "api.stripe.com") {
    assert(new Headers(init?.headers).get("Authorization") === "Bearer sk_test_fake", "stripe key sent");
    assert(new Headers(init?.headers).get("Stripe-Version") === "2025-03-31.basil", "API version pinned");
    if (url.pathname.startsWith("/v1/prices/")) return Response.json({ id: url.pathname.split("/").pop(), unit_amount: url.pathname.endsWith("price_dl") ? 500 : 300, currency: "usd" });
    if (url.pathname === "/v1/checkout/sessions") {
      lastCheckout = new URLSearchParams(String(init?.body));
      return Response.json({ id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" });
    }
  }
  return realFetch(input, init);
}) as typeof fetch;

const { handle, buildZip } = await import("../server.ts");
const BASE = "https://sudoku.tavernworks.dev";
const SITE = "https://tavernworks.dev";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const cookieOf = (r: Response, name: string) => {
  for (const c of r.headers.getSetCookie()) if (c.startsWith(name + "=")) return decodeURIComponent(c.split(";")[0].slice(name.length + 1));
  return "";
};

async function signIn(code: string): Promise<string> {
  const start = await handle(new Request(`${BASE}/auth/login?return=${encodeURIComponent(SITE + "/sudoku/play/")}`));
  assert(start.status === 302, "login redirects");
  const to = new URL(start.headers.get("location")!);
  assert(to.hostname === "id.twitch.tv" && to.searchParams.get("scope") === "user:read:subscriptions", "asks only for the sub-read scope");
  const nonce = cookieOf(start, "sos_state");
  const cb = await handle(new Request(`${BASE}/auth/callback?code=${code}&state=${encodeURIComponent(to.searchParams.get("state")!)}`, { headers: { cookie: `sos_state=${nonce}` } }));
  assert(cb.status === 302 && cb.headers.get("location") === SITE + "/sudoku/play/", "callback returns to the game: " + cb.headers.get("location"));
  const s = cookieOf(cb, "sos_session");
  assert(s, "session cookie set");
  return s;
}
const me = async (opts: { cookie?: string; key?: string; channel?: string; origin?: string }) => {
  const q = new URLSearchParams();
  if (opts.key) q.set("key", opts.key);
  if (opts.channel) q.set("channel", opts.channel);
  const h: Record<string, string> = { origin: opts.origin ?? SITE };
  if (opts.cookie) h.cookie = `sos_session=${encodeURIComponent(opts.cookie)}`;
  const r = await handle(new Request(`${BASE}/api/me?${q}`, { headers: h }));
  return { r, j: await r.json() };
};

Deno.test("signed out: nothing unlocked, downloads ask for sign-in, themes refused", async () => {
  const { j, r } = await me({});
  assert(!j.signedIn && !j.download && !j.cosmetics && j.key === null, "nothing unlocked");
  assert(r.headers.get("access-control-allow-origin") === SITE && r.headers.get("access-control-allow-credentials") === "true", "site may ask with its cookie");
  const d = await handle(new Request(`${BASE}/download/sudoku-on-stream.zip`));
  assert(d.status === 302 && d.headers.get("location")!.startsWith(BASE + "/auth/login"), "download sends to sign-in");
  const t = await handle(new Request(`${BASE}/themes.css`));
  assert(t.status === 403, "themes locked");
});

Deno.test("a state that doesn't match the cookie is refused", async () => {
  const start = await handle(new Request(`${BASE}/auth/login`));
  const st = new URL(start.headers.get("location")!).searchParams.get("state")!;
  const cb = await handle(new Request(`${BASE}/auth/callback?code=code-sub&state=${encodeURIComponent(st)}`, { headers: { cookie: "sos_state=wrong" } }));
  assert(cb.headers.get("location") === BASE + "/?m=error", "refused");
  const evil = await handle(new Request(`${BASE}/auth/login?return=${encodeURIComponent("https://evil.example/")}`));
  const st2 = new URL(evil.headers.get("location")!).searchParams.get("state")!;
  const cb2 = await handle(new Request(`${BASE}/auth/callback?code=code-sub&state=${encodeURIComponent(st2)}`, { headers: { cookie: `sos_state=${cookieOf(evil, "sos_state")}` } }));
  assert(cb2.headers.get("location") === BASE + "/", "never returns to another site");
});

async function zipFiles(res: Response): Promise<{ list: string; index: string }> {
  const f = await Deno.makeTempFile({ suffix: ".zip" });
  await Deno.writeFile(f, new Uint8Array(await res.arrayBuffer()));
  const list = new TextDecoder().decode((await new Deno.Command("unzip", { args: ["-l", f], stdout: "piped" }).output()).stdout);
  const top = list.includes("sudoku-offline/") ? "sudoku-offline" : "sudoku-on-stream";
  const index = new TextDecoder().decode((await new Deno.Command("unzip", { args: ["-p", f, `${top}/index.html`], stdout: "piped" }).output()).stdout);
  await Deno.remove(f);
  return { list, index };
}

Deno.test("subscriber: download and bonus themes unlocked", async () => {
  const s = await signIn("code-sub");
  const { j } = await me({ cookie: s });
  assert(j.signedIn && j.sub && j.download && j.cosmetics && j.key && !j.owner, JSON.stringify(j));
  const d = await handle(new Request(`${BASE}/download/sudoku-offline.zip`, { headers: { cookie: `sos_session=${encodeURIComponent(s)}` } }));
  assert(d.status === 200 && d.headers.get("content-type") === "application/zip", "download served");
  const z = await zipFiles(d);
  assert(z.list.includes("sudoku-offline/css/bonus-themes.css") && z.index.includes("SUDOKU_BONUS_THEMES = true") && z.index.includes('href="css/bonus-themes.css"'), "the offline copy carries the bonus themes");
  const ds = await handle(new Request(`${BASE}/download/sudoku-on-stream.zip`, { headers: { cookie: `sos_session=${encodeURIComponent(s)}` } }));
  assert((await zipFiles(ds)).list.includes("sudoku-on-stream/css/bonus-themes.css"), "so does the stream version");
  const t = await handle(new Request(`${BASE}/themes.css`, { headers: { cookie: `sos_session=${encodeURIComponent(s)}` } }));
  assert(t.status === 200, "themes served to a sub");
  const obs = await me({ key: j.key, channel: "subbie", origin: "null" });
  assert(obs.j.cosmetics, "a sub's key works on their own channel");
  const his = await me({ key: j.key, channel: "stonedsheamus", origin: "null" });
  assert(!his.j.cosmetics, "a sub's key doesn't work on another channel");
});

Deno.test("not a subscriber: download and themes locked", async () => {
  const s = await signIn("code-plain");
  const { j } = await me({ cookie: s });
  assert(j.signedIn && !j.sub && !j.download && !j.cosmetics, JSON.stringify(j));
  const d = await handle(new Request(`${BASE}/download/sudoku-on-stream.zip`, { headers: { cookie: `sos_session=${encodeURIComponent(s)}` } }));
  assert(d.status === 302 && d.headers.get("location") === BASE + "/?m=locked", "locked page");
});

Deno.test("owner: everything, and a stream key for OBS bound to his channel", async () => {
  const s = await signIn("code-owner");
  const { j } = await me({ cookie: s });
  assert(j.owner && j.download && j.cosmetics && j.key, JSON.stringify(j));
  const t = await handle(new Request(`${BASE}/themes.css`, { headers: { cookie: `sos_session=${encodeURIComponent(s)}` } }));
  assert(t.status === 200 && (await t.text()).includes("th-dragonfire"), "themes served");
  // OBS: no cookie, key in the link
  const obs = await me({ key: j.key, channel: "stonedsheamus", origin: "null" });
  assert(obs.j.cosmetics && !obs.j.signedIn, "key works on his channel: " + JSON.stringify(obs.j));
  assert(obs.r.headers.get("access-control-allow-origin") === "*" && !obs.r.headers.get("access-control-allow-credentials"), "no cookie for other origins");
  const other = await me({ key: j.key, channel: "someoneelse", origin: "null" });
  assert(!other.j.cosmetics, "key doesn't work on another channel");
  const solo = await me({ key: j.key, origin: "null" });
  assert(solo.j.cosmetics, "key works in solo play");
  const forged = await me({ key: "999.AAAAAAAAAAAAAAAAAAAAAA", channel: "stonedsheamus", origin: "null" });
  assert(!forged.j.cosmetics, "forged key refused");
  const css = await handle(new Request(`${BASE}/themes.css?key=${encodeURIComponent(j.key)}`));
  assert(css.status === 200, "themes by key");
  // A cookie sent from a page that isn't ours is ignored.
  const cross = await me({ cookie: s, origin: "https://evil.example" });
  assert(!cross.j.signedIn && !cross.j.cosmetics, "cookie ignored cross-site");
});

Deno.test("the zips match tools/package.sh and unzip cleanly", async () => {
  for (const kind of ["stream", "offline"] as const) {
    const z = await buildZip(kind);
    const f = await Deno.makeTempFile({ suffix: ".zip" });
    await Deno.writeFile(f, z.data);
    const out = await new Deno.Command("unzip", { args: ["-l", f], stdout: "piped" }).output();
    const list = new TextDecoder().decode(out.stdout);
    const test = await new Deno.Command("unzip", { args: ["-tq", f], stdout: "piped" }).output();
    assert(test.success, "unzip -t passes");
    if (kind === "stream") assert(list.includes("sudoku-on-stream/control.html") && list.includes("sudoku-on-stream/js/twitch.js"), "stream files");
    else {
      assert(list.includes("sudoku-offline/READ ME.txt") && !list.includes("twitch.js") && !list.includes("control.html"), "offline files");
      const ex = await new Deno.Command("unzip", { args: ["-p", f, "sudoku-offline/index.html"], stdout: "piped" }).output();
      assert(new TextDecoder().decode(ex.stdout).includes("SUDOKU_SOLO_ONLY = true"), "offline opens in solo");
    }
    await Deno.remove(f);
  }
});

async function webhook(event: unknown, secret = "whsec_fake") {
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`${t}.${body}`)));
  const hex = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  return await handle(new Request(`${BASE}/stripe/webhook`, { method: "POST", body, headers: { "stripe-signature": `t=${t},v1=${hex}` } }));
}

Deno.test("buying with Stripe: checkout for the signed-in account, unlocked by the signed webhook, locked again on refund", async () => {
  const s = await signIn("code-plain");
  const ck = { cookie: `sos_session=${encodeURIComponent(s)}` };
  const pg = await (await handle(new Request(`${BASE}/`, { headers: ck }))).text();
  assert(pg.includes("Buy the downloads · $5.00") && pg.includes("Buy the bonus themes · $3.00"), "buy buttons with prices");

  const evil = await handle(new Request(`${BASE}/buy/cosmetics`, { method: "POST", headers: { ...ck, origin: "https://evil.example" } }));
  assert(evil.status === 403, "other sites can't start a checkout");
  const out = await handle(new Request(`${BASE}/buy/cosmetics`, { method: "POST" }));
  assert(out.status === 303 && out.headers.get("location")!.includes("/auth/login"), "signed out goes to sign-in");
  const go = await handle(new Request(`${BASE}/buy/cosmetics`, { method: "POST", headers: { ...ck, origin: BASE } }));
  assert(go.status === 303 && go.headers.get("location") === "https://checkout.stripe.com/c/pay/cs_test_1", "sent to Stripe");
  assert(lastCheckout.get("client_reference_id") === "222" && lastCheckout.get("metadata[item]") === "cosmetics" && lastCheckout.get("line_items[0][price]") === "price_th" && lastCheckout.get("mode") === "payment", "checkout tied to the account and item");
  assert(lastCheckout.get("managed_payments[enabled]") === "true", "Managed Payments turned on");

  const paid = { type: "checkout.session.completed", data: { object: { id: "cs_test_1", client_reference_id: "222", metadata: { item: "cosmetics" }, payment_status: "paid", payment_intent: "pi_1", amount_total: 300, currency: "usd" } } };
  assert((await webhook(paid, "whsec_wrong")).status === 400, "unsigned webhook refused");
  assert(!(await me({ cookie: s })).j.cosmetics, "nothing unlocked by a fake webhook");
  assert((await webhook(paid)).status === 200, "webhook accepted");
  assert((await webhook(paid)).status === 200, "repeat webhook is fine");
  let j = (await me({ cookie: s })).j;
  assert(j.cosmetics && !j.download && j.key, "themes unlocked, download still locked: " + JSON.stringify(j));
  const pg2 = await (await handle(new Request(`${BASE}/`, { headers: ck }))).text();
  assert(!pg2.includes("Buy the bonus themes") && pg2.includes("Buy the downloads"), "only the locked item is for sale");
  const again = await handle(new Request(`${BASE}/buy/cosmetics`, { method: "POST", headers: ck }));
  assert(again.headers.get("location") === BASE + "/", "can't buy what you have");

  // A pending (bank) payment unlocks only once it succeeds.
  await webhook({ type: "checkout.session.completed", data: { object: { id: "cs_test_2", client_reference_id: "222", metadata: { item: "download" }, payment_status: "unpaid", payment_intent: "pi_2" } } });
  assert(!(await me({ cookie: s })).j.download, "pending isn't unlocked");
  await webhook({ type: "checkout.session.async_payment_succeeded", data: { object: { id: "cs_test_2", client_reference_id: "222", metadata: { item: "download" }, payment_status: "paid", payment_intent: "pi_2" } } });
  assert((await me({ cookie: s })).j.download, "unlocked once paid");

  await webhook({ type: "charge.refunded", data: { object: { payment_intent: "pi_1", refunded: true } } });
  j = (await me({ cookie: s })).j;
  assert(!j.cosmetics && j.download, "refund locks only what was refunded");
  const dz = await zipFiles(await handle(new Request(`${BASE}/download/sudoku-offline.zip`, { headers: { cookie: `sos_session=${encodeURIComponent(s)}` } })));
  assert(!dz.list.includes("bonus-themes.css") && !dz.index.includes("SUDOKU_BONUS_THEMES"), "no bonus themes in the copy without them");
  await webhook(paid); // a late repeat of the old event doesn't re-unlock it
  assert(!(await me({ cookie: s })).j.cosmetics, "stays locked after a refund");
  await webhook({ type: "charge.dispute.created", data: { object: { payment_intent: "pi_2" } } });
  assert(!(await me({ cookie: s })).j.download, "a dispute locks it");
});
