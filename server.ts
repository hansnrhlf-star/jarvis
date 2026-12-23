import { createServer } from "node:http";
import OpenAI from "openai";
import { createClient } from "@supabase/supabase-js";
import { TOOLS, check, hold, confirm, cancelAll, type Role } from "./policy.js";

const env = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`Env ${k} belum diisi`); return v; };
const ai = new OpenAI({ apiKey: env("OPENAI_API_KEY") });
const model = env("OPENAI_MODEL");
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
const active = new Map<string, Set<AbortController>>();
const hits = new Map<string, number[]>();

async function audit(user: string, action: string, detail: object = {}) {
  const { error } = await db.from("audit_logs").insert({ user_id: user, action, detail });
  if (error) throw new Error("Audit log gagal, aksi dibatalkan");
}
async function salesSummary() {
  // Maksimal baris per query dibatasi Supabase; tolak total parsial.
  const { data, error, count } = await db.from("orders").select("total,cost", { count: "exact" }).eq("status", "paid");
  if (error || !data || count !== data.length) return { error: "Data penjualan tidak bisa diambil lengkap" };
  return { orders: data.length, sales: data.reduce((s, o) => s + Number(o.total), 0), profit: data.reduce((s, o) => s + Number(o.total) - Number(o.cost), 0) };
}
const tools: OpenAI.Chat.ChatCompletionTool[] = Object.entries(TOOLS).map(([name, t]) => ({
  type: "function",
  function: { name, parameters: { type: "object", properties: Object.fromEntries(Object.entries(t.args).map(([k, type]) => [k, { type }])), required: Object.keys(t.args) } },
}));

createServer(async (req, res) => {
  res.setHeader("access-control-allow-origin", process.env.WEB_ORIGIN ?? "http://localhost:5173");
  res.setHeader("access-control-allow-headers", "authorization,content-type");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  const json = (code: number, body: object) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  try {
    const token = req.headers.authorization?.replace("Bearer ", "");
    const { data } = token ? await db.auth.getUser(token) : { data: { user: null } };
    if (!data.user) return json(401, { error: "Belum login" });
    const user = data.user.id;
    if (req.method !== "POST") return json(404, {});
    if (req.url === "/stop") {
      active.get(user)?.forEach(c => c.abort()); cancelAll(user);
      await audit(user, "emergency_stop");
      return json(200, { stopped: true });
    }
    const recent = (hits.get(user) ?? []).filter(t => t > Date.now() - 60_000);
    if (recent.length >= 20) return json(429, { error: "Terlalu banyak permintaan" });
    hits.set(user, [...recent, Date.now()]);
    let raw = "";
    for await (const chunk of req) { raw += chunk; if (raw.length > 10_000) return json(413, {}); }
    const body = JSON.parse(raw || "{}");
    if (req.url === "/confirm") {
      const p = confirm(user, String(body.id));
      if (!p) return json(404, { error: "Konfirmasi tidak berlaku" });
      await audit(user, "confirmed", { tool: p.name });
      return json(200, { device_action: { name: p.name, args: p.args } });
    }
    if (req.url !== "/chat" || typeof body.message !== "string") return json(400, {});
    const profile = await db.from("profiles").select("role").eq("id", user).single();
    const role: Role = profile.data?.role === "ceo" ? "ceo" : "staff";
    const abort = new AbortController();
    const set = active.get(user) ?? new Set(); set.add(abort); active.set(user, set);
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (event: string, d: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(d)}\n\n`);
    try {
      const stream = ai.chat.completions.stream({ model, tools, messages: [
        { role: "system", content: "Kamu JARVIS, asisten ZIPZY CELL. Jawab dalam Bahasa Indonesia. Jangan mengarang data. Jangan mengklaim aksi perangkat sudah berhasil." },
        { role: "user", content: body.message },
      ] }, { signal: abort.signal });
      stream.on("content", delta => send("text", delta));
      const msg = await stream.finalMessage();
      for (const call of msg.tool_calls ?? []) {
        if (call.type !== "function" || abort.signal.aborted) continue;
        const name = call.function.name;
        const args = JSON.parse(call.function.arguments || "{}");
        const verdict = check(name, role, args);
        await audit(user, "tool_request", { name, verdict });
        if (abort.signal.aborted) break;
        if (verdict === "deny") send("denied", { name });
        else if (verdict === "confirm") send("confirm", { id: hold(user, name, args), name, args });
        else if (name === "sales_summary") send("data", await salesSummary());
        else send("device_action", { name, args });
      }
      send("done", {});
    } catch {
      send("error", { error: abort.signal.aborted ? "Dihentikan" : "Permintaan AI gagal" });
    } finally { set.delete(abort); res.end(); }
  } catch {
    if (!res.headersSent) json(500, { error: "Kesalahan server" }); else res.end();
  }
}).listen(Number(process.env.PORT ?? 8787));
