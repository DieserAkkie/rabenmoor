import { DurableObject } from "cloudflare:workers";

/* Rabenmoor: Jeder Raumcode ist ein eigener Raum. Der Raum reicht Nachrichten zwischen Tablet und Handys nur weiter
   und speichert davon nichts. Gespeichert wird allein der Schlüssel, mit dem das Tablet seinen Raum wieder öffnet. */
const CODE = /^[A-HJ-NP-Z2-9]{5}$/, PID = /^[a-z0-9]{12,40}$/, KEY = /^[a-z0-9]{32}$/;
const STUNDEN = 12 * 3600e3, HANDYS = 40;

export default {
  async fetch(req, env) {
    const u = new URL(req.url), ws = (req.headers.get("Upgrade") || "").toLowerCase() === "websocket";
    const m = u.pathname.match(/^\/ws\/(host|handy)\/([A-Z0-9]+)$/);
    if (m) {
      const id = u.searchParams.get(m[1] === "host" ? "key" : "pid") || "";
      if (!ws || !CODE.test(m[2]) || !(m[1] === "host" ? KEY : PID).test(id)) return new Response("?", { status: 400 });
      return env.RAUM.get(env.RAUM.idFromName(m[2])).fetch(req);
    }
    if (req.method !== "GET" && req.method !== "HEAD") return new Response("?", { status: 405 });
    if (u.pathname === "/" || CODE.test(u.pathname.slice(1).toUpperCase())) {
      const r = await env.SEITE.fetch(new Request(new URL("/join.html", u), { method: req.method }));
      const h = new Headers(r.headers);
      h.set("Cache-Control", "no-store"); h.set("X-Content-Type-Options", "nosniff"); h.set("Referrer-Policy", "no-referrer"); h.set("X-Frame-Options", "DENY");
      return new Response(r.body, { status: r.status, headers: h });
    }
    return new Response("Seite nicht gefunden", { status: 404 });
  }
};

export class Raum extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("p", "o")); // Lebenszeichen, ohne den Raum zu wecken
  }

  host() { return this.ctx.getWebSockets("host").find(w => w.readyState === 1); }

  async fetch(req) {
    const u = new URL(req.url), alsHost = u.pathname.startsWith("/ws/host/");
    const [client, ws] = Object.values(new WebSocketPair());
    const key = await this.ctx.storage.get("key");
    if (alsHost) {
      const k = u.searchParams.get("key");
      if (key && key !== k) return this.nein(client, ws, 4403, "Raum belegt");
      if (!key) await this.ctx.storage.put("key", k);
      await this.ctx.storage.setAlarm(Date.now() + STUNDEN);
      const alt = this.ctx.getWebSockets("host");
      this.ctx.acceptWebSocket(ws, ["host"]);
      alt.forEach(w => zu(w, 4001, "ersetzt"));
      const da = new Set(this.handys().map(w => pidVon(this.ctx, w)));
      da.forEach(from => sag(ws, { from, msg: { t: "on" } }));
      this.handys().forEach(w => sag(w, { t: "host", on: true }));
    } else {
      if (!key) return this.nein(client, ws, 4404, "Raum unbekannt");
      const pid = u.searchParams.get("pid"), alt = this.ctx.getWebSockets("p:" + pid);
      if (!alt.length && this.handys().length >= HANDYS) return this.nein(client, ws, 4429, "Raum voll");
      this.ctx.acceptWebSocket(ws, ["handy", "p:" + pid]);
      alt.forEach(w => zu(w, 4001, "ersetzt"));
      const h = this.host();
      sag(ws, { t: "host", on: !!h });
      if (h) sag(h, { from: pid, msg: { t: "on" } });
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  nein(client, ws, code, text) { ws.accept(); ws.close(code, text); return new Response(null, { status: 101, webSocket: client }); }

  handys() { return this.ctx.getWebSockets("handy").filter(w => w.readyState === 1); }

  webSocketMessage(ws, text) {
    const tags = this.ctx.getTags(ws);
    if (typeof text !== "string" || text.length > (tags[0] === "host" ? 200000 : 4000)) return zu(ws, 1009, "zu lang");
    let d; try { d = JSON.parse(text); } catch { return; }
    if (!d || typeof d !== "object") return;
    if (tags[0] === "host") {
      if (PID.test(d.to || "")) for (const w of this.ctx.getWebSockets("p:" + d.to)) sag(w, d.msg);
    } else {
      const h = this.host();
      const ok = !!h && sag(h, { from: pidVon(this.ctx, ws), msg: d.msg });
      sag(ws, { t: "ack", n: d.n, ok });
    }
  }

  webSocketClose(ws, code) { zu(ws, code >= 3000 || code === 1000 ? code : 1000, ""); this.weg(ws); }
  webSocketError(ws) { this.weg(ws); }

  weg(ws) {
    const tags = this.ctx.getTags(ws), offen = w => w !== ws && w.readyState === 1;
    if (tags[0] === "host") { if (!this.ctx.getWebSockets("host").some(offen)) this.handys().forEach(w => sag(w, { t: "host", on: false })); return; }
    const h = this.host();
    if (h && !this.ctx.getWebSockets(tags[1]).some(offen)) sag(h, { from: tags[1].slice(2), msg: { t: "off" } });
  }

  async alarm() {
    if (this.host()) return this.ctx.storage.setAlarm(Date.now() + STUNDEN);
    this.ctx.getWebSockets().forEach(w => zu(w, 4404, "Raum geschlossen"));
    await this.ctx.storage.deleteAll();
  }
}

const pidVon = (ctx, w) => ctx.getTags(w)[1].slice(2);
const sag = (w, m) => { try { w.send(JSON.stringify(m)); return true; } catch { return false; } };
const zu = (w, code, text) => { try { w.close(code, text); } catch { } };
