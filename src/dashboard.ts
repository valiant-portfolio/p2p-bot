// Built-in web dashboard for the P2P desk. Served by the engine process (so
// pm2 already runs it). Password-protected via HTTP Basic Auth. Reads/writes
// the same Mongo the engine uses — nothing else is exposed.
//
// Routes:
//   GET  /            -> the HTML page (single file, inline)
//   GET  /api/state   -> JSON: config, stats, recent orders/payments/events
//   POST /api/config  -> update the config doc (arm/disarm release, set cap)
//
// Security: if DASHBOARD_PASS is empty the dashboard does NOT start (never run
// open). Basic Auth over plain HTTP is fine for a single-user IP; add a domain
// + HTTPS (e.g. Caddy) before sharing the URL widely.

import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { config } from "./config.js";
import type { Collections } from "./db.js";

function authed(req: http.IncomingMessage): boolean {
  const h = req.headers.authorization ?? "";
  if (!h.startsWith("Basic ")) return false;
  let decoded = "";
  try {
    decoded = Buffer.from(h.slice(6), "base64").toString("utf8");
  } catch {
    return false;
  }
  const i = decoded.indexOf(":");
  const user = decoded.slice(0, i);
  const pass = decoded.slice(i + 1);
  const a = Buffer.from(`${user}:${pass}`);
  const b = Buffer.from(`${config.dashboard.user}:${config.dashboard.pass}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

function send(res: http.ServerResponse, code: number, body: string, type = "application/json") {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

async function buildState(c: Collections) {
  const [cfg, orders, payments, events] = await Promise.all([
    c.config.findOne({ _id: "config" }),
    c.orders.find({}).sort({ updatedAt: -1 }).limit(60).toArray(),
    c.payments.find({}).sort({ createdAt: -1 }).limit(40).toArray(),
    c.events.find({}).sort({ createdAt: -1 }).limit(40).toArray(),
  ]);
  const stats: Record<string, number> = {};
  for (const o of orders) stats[o.state] = (stats[o.state] ?? 0) + 1;
  return { cfg, orders, payments, events, stats, bybitTestnet: config.bybit.testnet };
}

export function startDashboard(c: Collections): void {
  if (!config.dashboard.pass) {
    console.warn("[dashboard] DASHBOARD_PASS not set — dashboard disabled (won't run without a password)");
    return;
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!authed(req)) {
        res.writeHead(401, { "WWW-Authenticate": 'Basic realm="P2P Desk"' });
        res.end("Auth required");
        return;
      }
      const url = new URL(req.url ?? "/", "http://localhost");

      if (req.method === "GET" && url.pathname === "/") {
        return send(res, 200, PAGE, "text/html; charset=utf-8");
      }
      if (req.method === "GET" && url.pathname === "/api/state") {
        return send(res, 200, JSON.stringify(await buildState(c)));
      }
      if (req.method === "POST" && url.pathname === "/api/config") {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw || "{}");
        const set: Record<string, unknown> = { updatedAt: new Date() };
        if (typeof body.autonomous === "boolean") set.autonomous = body.autonomous;
        if (typeof body.autoReleaseEnabled === "boolean") set.autoReleaseEnabled = body.autoReleaseEnabled;
        if (typeof body.autoPayoutEnabled === "boolean") set.autoPayoutEnabled = body.autoPayoutEnabled;
        if (typeof body.requireNameMatch === "boolean") set.requireNameMatch = body.requireNameMatch;
        if (Number.isFinite(body.maxAutoReleaseNgn)) set.maxAutoReleaseNgn = Math.max(0, Math.floor(body.maxAutoReleaseNgn));
        await c.config.updateOne({ _id: "config" }, { $set: set });
        await c.events.insertOne({ kind: "config_changed", detail: JSON.stringify(set), createdAt: new Date() });
        return send(res, 200, JSON.stringify({ ok: true }));
      }
      send(res, 404, JSON.stringify({ error: "not found" }));
    } catch (err) {
      send(res, 500, JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  });

  server.listen(config.dashboard.port, () => {
    console.log(`[dashboard] listening on :${config.dashboard.port}`);
  });
}

// --- the page (single file, vanilla JS, polls /api/state) --------------------
const PAGE = /* html */ `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>P2P Desk</title>
<style>
  :root { --bg:#0b0f14; --card:#121922; --line:#1f2a36; --fg:#e6edf3; --muted:#8aa0b2; --cyan:#18C2DC; --green:#2ecc71; --amber:#f0a73b; --red:#e5534b; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:14px/1.5 ui-sans-serif,system-ui,Segoe UI,Roboto,sans-serif; }
  header { padding:16px 20px; border-bottom:1px solid var(--line); display:flex; align-items:center; gap:16px; flex-wrap:wrap; }
  h1 { font-size:16px; margin:0; letter-spacing:.3px; }
  .pill { padding:4px 10px; border-radius:999px; font-weight:600; font-size:12px; }
  .watch { background:rgba(240,167,59,.15); color:var(--amber); border:1px solid var(--amber); }
  .armed { background:rgba(229,83,75,.15); color:var(--red); border:1px solid var(--red); }
  .wrap { padding:20px; display:grid; gap:20px; max-width:1200px; margin:0 auto; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:12px; }
  .stat { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:14px; }
  .stat b { font-size:22px; display:block; }
  .stat span { color:var(--muted); font-size:12px; text-transform:uppercase; letter-spacing:.5px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; overflow:hidden; }
  .card h2 { font-size:13px; margin:0; padding:12px 14px; border-bottom:1px solid var(--line); color:var(--muted); text-transform:uppercase; letter-spacing:.5px; }
  table { width:100%; border-collapse:collapse; }
  th,td { text-align:left; padding:9px 14px; border-bottom:1px solid var(--line); font-size:13px; white-space:nowrap; }
  th { color:var(--muted); font-weight:600; font-size:11px; text-transform:uppercase; }
  tr:last-child td { border-bottom:0; }
  .tag { padding:2px 8px; border-radius:6px; font-size:11px; font-weight:600; }
  .s_new{background:#22303d;color:#9fb4c6} .s_awaiting_payment{background:rgba(240,167,59,.15);color:var(--amber)}
  .s_payment_confirmed{background:rgba(24,194,220,.15);color:var(--cyan)} .s_released,.s_completed{background:rgba(46,204,113,.15);color:var(--green)}
  .s_needs_human{background:rgba(229,83,75,.15);color:var(--red)} .s_cancelled{background:#2a2f36;color:#889}
  .controls { display:flex; gap:10px; align-items:center; flex-wrap:wrap; padding:14px; }
  button { background:var(--cyan); color:#002; border:0; border-radius:8px; padding:8px 14px; font-weight:700; cursor:pointer; }
  button.off { background:var(--red); color:#fff; }
  input { background:#0c1218; border:1px solid var(--line); color:var(--fg); border-radius:8px; padding:8px 10px; width:140px; }
  .muted { color:var(--muted); } .mono { font-family:ui-monospace,monospace; font-size:12px; }
  a { color:var(--cyan); }
</style></head>
<body>
<header>
  <h1>⚡ P2P Desk</h1>
  <span id="mode" class="pill watch">WATCH MODE</span>
  <span id="env" class="muted"></span>
  <span class="muted" style="margin-left:auto" id="updated"></span>
</header>
<div class="wrap">
  <div class="grid" id="stats"></div>

  <div class="card">
    <h2>Release control</h2>
    <div class="controls">
      <label class="muted">Max auto-release (₦)</label>
      <input id="cap" type="number" min="0" step="1000" value="0">
      <button id="arm">Arm auto-release</button>
      <button id="disarm" class="off">Disarm</button>
      <span class="muted" id="cfgnote"></span>
    </div>
  </div>

  <div class="card">
    <h2>Orders</h2>
    <table><thead><tr><th>Order</th><th>Side</th><th>Amount</th><th>Qty</th><th>State</th><th>Counterparty</th><th>Updated</th></tr></thead>
    <tbody id="orders"></tbody></table>
  </div>

  <div class="card">
    <h2>Payments confirmed</h2>
    <table><thead><tr><th>Order</th><th>₦ Paid</th><th>Sender</th><th>Name match</th><th>When</th></tr></thead>
    <tbody id="payments"></tbody></table>
  </div>

  <div class="card">
    <h2>Activity</h2>
    <table><thead><tr><th>When</th><th>Event</th><th>Detail</th></tr></thead>
    <tbody id="events"></tbody></table>
  </div>
</div>
<script>
const money = n => "₦" + Number(n||0).toLocaleString();
const when = d => d ? new Date(d).toLocaleString() : "";
const side = s => s === 1 ? "SELL" : s === 0 ? "BUY" : "?";
function esc(s){ return String(s??"").replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c])); }

async function load(){
  const r = await fetch('/api/state'); if(!r.ok) return;
  const s = await r.json();
  const cfg = s.cfg || {};
  const armed = cfg.autonomous && cfg.autoReleaseEnabled && cfg.maxAutoReleaseNgn > 0;
  const mode = document.getElementById('mode');
  mode.textContent = armed ? 'ARMED — auto-releasing ≤ ' + money(cfg.maxAutoReleaseNgn) : 'WATCH MODE';
  mode.className = 'pill ' + (armed ? 'armed' : 'watch');
  document.getElementById('env').textContent = s.bybitTestnet ? 'Bybit testnet' : 'Bybit mainnet';
  document.getElementById('updated').textContent = 'updated ' + new Date().toLocaleTimeString();
  document.getElementById('cfgnote').textContent = 'name match ' + (cfg.requireNameMatch ? 'required' : 'off');
  if(document.activeElement.id !== 'cap') document.getElementById('cap').value = cfg.maxAutoReleaseNgn || 0;

  const order = ['needs_human','awaiting_payment','payment_confirmed','new','released','completed','cancelled'];
  document.getElementById('stats').innerHTML = order.filter(k=>s.stats[k]).map(k =>
    '<div class="stat"><b>'+s.stats[k]+'</b><span>'+k.replace(/_/g,' ')+'</span></div>').join('') || '<div class="stat muted">no orders yet</div>';

  document.getElementById('orders').innerHTML = (s.orders||[]).map(o =>
    '<tr><td class="mono">'+esc(o.bybitOrderId)+'</td><td>'+side(o.side)+'</td><td>'+money(o.fiatAmount)+'</td><td>'+esc(o.quantity)+' '+esc(o.tokenId)+
    '</td><td><span class="tag s_'+esc(o.state)+'">'+esc(o.state)+'</span></td><td>'+esc(o.counterpartyName)+'</td><td class="muted">'+when(o.updatedAt)+'</td></tr>').join('');

  document.getElementById('payments').innerHTML = (s.payments||[]).map(p =>
    '<tr><td class="mono">'+esc(p.orderId)+'</td><td>'+money(p.confirmedAmount)+'</td><td>'+esc(p.senderName)+
    '</td><td>'+(p.nameMatched?'<span class="tag s_released">OK</span>':'<span class="tag s_needs_human">no</span>')+'</td><td class="muted">'+when(p.confirmedAt)+'</td></tr>').join('');

  document.getElementById('events').innerHTML = (s.events||[]).map(e =>
    '<tr><td class="muted">'+when(e.createdAt)+'</td><td>'+esc(e.kind)+'</td><td class="muted">'+esc(e.detail)+'</td></tr>').join('');
}
async function setCfg(patch){
  await fetch('/api/config',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(patch)});
  load();
}
document.getElementById('arm').onclick = () => {
  const cap = Number(document.getElementById('cap').value)||0;
  if(cap<=0) return alert('Set a max auto-release amount above 0 first.');
  if(!confirm('ARM auto-release for orders up to '+money(cap)+'? The bot will release escrow automatically on confirmed payments.')) return;
  setCfg({autonomous:true, autoReleaseEnabled:true, maxAutoReleaseNgn:cap});
};
document.getElementById('disarm').onclick = () => setCfg({autonomous:false, autoReleaseEnabled:false});
load(); setInterval(load, 10000);
</script>
</body></html>`;
