import { randomUUID } from "node:crypto";
export type Role = "ceo" | "staff";
export const TOOLS = {
  open_app: { sensitive: false, roles: ["ceo", "staff"], args: { name: "string" } },
  set_volume: { sensitive: false, roles: ["ceo", "staff"], args: { percent: "number" } },
  send_message: { sensitive: true, roles: ["ceo", "staff"], args: { to: "string", text: "string" } },
  sales_summary: { sensitive: false, roles: ["ceo"], args: {} },
} as const;
export type ToolName = keyof typeof TOOLS;

export function check(name: string, role: Role, args: Record<string, unknown>) {
  if (!Object.hasOwn(TOOLS, name)) return "deny";
  const t = TOOLS[name as ToolName];
  if (!(t.roles as readonly string[]).includes(role)) return "deny";
  const ok = Object.entries(t.args).every(([k, type]) => typeof args[k] === type);
  if (!ok) return "deny";
  return t.sensitive ? "confirm" : "allow";
}

type Pending = { user: string; name: string; args: object; expires: number };
const pending = new Map<string, Pending>();
export function hold(user: string, name: string, args: object, now = Date.now()) {
  const id = randomUUID();
  pending.set(id, { user, name, args, expires: now + 60_000 });
  return id;
}
export function confirm(user: string, id: string, now = Date.now()) {
  const p = pending.get(id);
  if (!p || p.user !== user) return null;
  pending.delete(id);
  return p.expires > now ? p : null;
}
export function cancelAll(user: string) {
  for (const [id, p] of pending) if (p.user === user) pending.delete(id);
}
