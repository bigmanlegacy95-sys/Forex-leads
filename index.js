// Forex Leads Direct API (Cloudflare Worker).
// Creates orders with a unique amount, watches incoming USDT transfers through public JSON-RPC,
// emails an expiring download link when an exact payment confirms, and serves files from R2.

const PACKS = {
  starter: { p: 100 },
  growth: { p: 200 },
  popular: { p: 350 },
  enterprise: { p: 600 },
};
const NETS = {
  BEP20: { contract: "0x55d398326f99059ff775485246999027b3197955", dec: 18, conf: 3, rpc: "BSC_RPC", def: "https://bsc-rpc.publicnode.com" },
  ERC20: { contract: "0xdac17f958d2ee523a2206206994597c13d831ec7", dec: 6, conf: 6, rpc: "ETH_RPC", def: "https://ethereum-rpc.publicnode.com" },
};
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ORDER_MS = 30 * 60e3;
const rid = () => crypto.randomUUID().replace(/-/g, "");

const cors = (env) => ({
  "access-control-allow-origin": env.ALLOWED_ORIGIN || "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "content-type",
});
const json = (env, data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...cors(env), "content-type": "application/json" } });

async function rpc(url, method, params) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

async function createOrder(env, req) {
  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  const count = parseInt((await env.ORDERS.get(`ip:${ip}`)) || "0");
  if (count >= 8) return json(env, { error: "rate_limited" }, 429);

  const body = await req.json();
  const pack = PACKS[body.pack], net = NETS[body.network];
  const email = String(body.email || "").trim().toLowerCase();
  if (!pack || !net || email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json(env, { error: "bad_request" }, 400);
  await env.ORDERS.put(`ip:${ip}`, String(count + 1), { expirationTtl: 900 });

  let cents = 0;
  for (let i = 0; i < 40; i++) {
    const c = 1 + Math.floor(Math.random() * 99);
    if (!(await env.ORDERS.get(`amt:${body.network}:${pack.p}.${c}`))) { cents = c; break; }
  }
  if (!cents) return json(env, { error: "busy" }, 503);

  const head = parseInt(await rpc(env[net.rpc] || net.def, "eth_blockNumber", []), 16);
  const amount = (pack.p + cents / 100).toFixed(2);
  const o = { id: rid().slice(0, 16), pack: body.pack, network: body.network, email, amount, start: head - 5, created: Date.now(), expires: Date.now() + ORDER_MS, status: "pending" };
  await env.ORDERS.put(`order:${o.id}`, JSON.stringify(o), { expirationTtl: 90 * 86400 });
  await env.ORDERS.put(`amt:${body.network}:${pack.p}.${cents}`, o.id, { expirationTtl: 1900 });
  await env.ORDERS.put(`pend:${o.id}`, "1", { expirationTtl: 1900 });
  return json(env, { id: o.id, amount, address: env.ADDRESS, expires: o.expires });
}

async function reconcile(env) {
  const ids = (await env.ORDERS.list({ prefix: "pend:" })).keys.map((k) => k.name.slice(5));
  if (!ids.length) return;
  const orders = (await Promise.all(ids.map((id) => env.ORDERS.get(`order:${id}`, "json"))))
    .filter((o) => o && o.status === "pending" && Date.now() < o.expires + 120000);
  const to = "0x" + env.ADDRESS.slice(2).toLowerCase().padStart(64, "0");

  for (const [name, net] of Object.entries(NETS)) {
    const mine = orders.filter((o) => o.network === name);
    if (!mine.length) continue;
    try {
      const url = env[net.rpc] || net.def;
      const head = parseInt(await rpc(url, "eth_blockNumber", []), 16);
      const unit = 10n ** BigInt(net.dec - 2);
      for (let a = Math.min(...mine.map((o) => o.start)); a <= head; a += 2000) {
        const logs = await rpc(url, "eth_getLogs", [{ address: net.contract, fromBlock: "0x" + a.toString(16), toBlock: "0x" + Math.min(a + 1999, head).toString(16), topics: [TRANSFER, null, to] }]);
        for (const l of logs) {
          if (head - parseInt(l.blockNumber, 16) + 1 < net.conf) continue;
          const key = `tx:${l.transactionHash}:${parseInt(l.logIndex, 16)}`;
          if (await env.ORDERS.get(key)) continue;
          const v = BigInt(l.data);
          const o = mine.find((m) => {
            const e = BigInt(Math.round(parseFloat(m.amount) * 100)) * unit;
            return m.status === "pending" && v >= e && v < e + unit;
          });
          if (o) await fulfil(env, o, key, l.transactionHash);
        }
      }
    } catch (e) {
      console.log("reconcile failed", name, e.message);
    }
  }
}

async function fulfil(env, o, key, hash) {
  o.status = "paid"; o.tx = hash; o.token = rid() + rid();
  await env.ORDERS.put(`order:${o.id}`, JSON.stringify(o), { expirationTtl: 90 * 86400 });
  await env.ORDERS.put(key, o.id, { expirationTtl: 90 * 86400 });
  await env.ORDERS.put(`dl:${o.token}`, JSON.stringify({ pack: o.pack, n: 0, exp: Date.now() + 7 * 86400e3 }), { expirationTtl: 7 * 86400 });
  await env.ORDERS.delete(`pend:${o.id}`);
  const link = `${env.PUBLIC_URL}/download/${o.token}`;
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      from: env.FROM_EMAIL, to: o.email, subject: "Your Forex Leads Direct download",
      html: `<p>Thanks for your order ${o.id}. Your payment is confirmed.</p><p><a href="${link}">Download your lead file</a></p><p>The link works for 7 days and up to 5 downloads.</p>`,
    }),
  });
  if (!r.ok) console.log("email failed", r.status, await r.text());
}

async function getOrder(env, id, ctx) {
  let o = await env.ORDERS.get(`order:${id}`, "json");
  if (!o) return json(env, { error: "not_found" }, 404);
  if (o.status === "pending") {
    const last = parseInt((await env.ORDERS.get("lastrun")) || "0");
    if (Date.now() - last > 8000) {
      await env.ORDERS.put("lastrun", String(Date.now()), { expirationTtl: 60 });
      await reconcile(env);
      o = await env.ORDERS.get(`order:${id}`, "json");
    }
  }
  if (o.status === "paid") return json(env, { status: "paid", downloadUrl: `${env.PUBLIC_URL}/download/${o.token}` });
  return json(env, { status: Date.now() > o.expires + 120000 ? "expired" : "pending" });
}

async function download(env, token) {
  const d = await env.ORDERS.get(`dl:${token}`, "json");
  if (!d || Date.now() > d.exp || d.n >= 5) return new Response("This download link is invalid or has expired. Contact support.", { status: 410 });
  const file = await env.LEADS.get(`${d.pack}.csv`);
  if (!file) return new Response("File unavailable. Contact support.", { status: 500 });
  d.n++;
  await env.ORDERS.put(`dl:${token}`, JSON.stringify(d), { expirationTtl: Math.max(60, Math.ceil((d.exp - Date.now()) / 1000)) });
  return new Response(file.body, { headers: { "content-type": "text/csv", "content-disposition": `attachment; filename="forex-leads-${d.pack}.csv"`, "cache-control": "no-store" } });
}

export default {
  async fetch(req, env, ctx) {
    const { pathname } = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { headers: cors(env) });
    try {
      if (req.method === "POST" && pathname === "/orders") return await createOrder(env, req);
      let m = pathname.match(/^\/orders\/([a-f0-9]{16})$/);
      if (req.method === "GET" && m) return await getOrder(env, m[1], ctx);
      m = pathname.match(/^\/download\/([a-f0-9]{64})$/);
      if (req.method === "GET" && m) return await download(env, m[1]);
      return json(env, { error: "not_found" }, 404);
    } catch (e) {
      console.log("error", e.message);
      return json(env, { error: "server_error" }, 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(reconcile(env));
  },
};
