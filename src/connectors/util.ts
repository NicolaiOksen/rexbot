import { createHmac } from "node:crypto";
import type { HttpRequest } from "../types.ts";
import { safeEqual } from "../http.ts";

export type Obj = Record<string, unknown>;
export const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
export const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

export function header(req: HttpRequest, name: string): string {
  const v = req.headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : (v ?? "");
}

/** Constant-time check of a hex HMAC-SHA256 of the raw body, with an optional prefix such as `sha256=`. */
export function verifyHmac(secret: string, body: Buffer, signature: string, prefix = ""): boolean {
  return safeEqual(signature, prefix + createHmac("sha256", secret).update(body).digest("hex"));
}

export function required(config: Obj, key: string, type: string): string {
  const v = config[key];
  if (typeof v !== "string" || !v) throw new Error(`${type} connector needs "${key}"`);
  return v;
}

/** True when `text` mentions `@name` as a whole word. */
export function mentions(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w@])@${escaped}(?![\\w-])`, "i").test(text);
}

/** A bounded set of recently seen ids, for delivery dedupe and recognizing the connector's own posts. */
export class RecentIds {
  ids = new Set<string>();
  limit = 1000;
  has(id: string): boolean {
    return id !== "" && this.ids.has(id);
  }
  add(id: string): void {
    if (!id) return;
    this.ids.add(id);
    if (this.ids.size > this.limit) this.ids.delete(this.ids.values().next().value!);
  }
}

export async function postJson(url: string, body: unknown, headers: Record<string, string>): Promise<Obj> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json; charset=utf-8", ...headers }, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status} ${text.slice(0, 300)}`);
  try {
    return obj(JSON.parse(text));
  } catch {
    return {};
  }
}
