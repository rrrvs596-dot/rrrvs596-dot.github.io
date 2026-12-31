// clinic-api split file 1/4: constants, types, field allowlist, small helpers.
// Deploy with auth.ts, billing.ts and index.ts in the same function.

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
export const SESSION_MS = 7 * 24 * 3600 * 1000;
export const MAX_FAILURES = 5;
export const LOCK_MS = 15 * 60 * 1000;

export type Role = "owner" | "employee";
export type Json = Record<string, unknown>;

// Strict field allowlist per table. Anything else is rejected, so a
// crafted request cannot write columns the app never writes.
export const FIELDS: Record<string, string[]> = {
  medicines: ["id", "name", "generic", "strength", "form", "unit", "company", "mrp", "created_at"],
  batches: ["id", "medicine_id", "batch_no", "receiving_date", "expiry_date", "qty_received", "qty_remaining", "supplier", "purchase_rate", "selling_price", "entry_date", "created_by", "created_at"],
  movements: ["id", "medicine_id", "batch_id", "type", "qty", "date", "note", "created_by", "created_at", "opd_id"],
  opd: ["id", "patient_name", "mobile", "date", "amount", "items", "complaint", "diagnosis", "follow_up_date", "prescription_photo", "created_by", "created_at",
    "address", "age", "sex", "bp", "pulse", "temp", "spo2", "weight", "serial_no", "fee", "fee_paid", "bill_total", "amount_paid", "payment_mode", "status", "investigations", "billing_amount", "discount_percent", "discount_amount", "result", "result_date", "result_note"],
  investigations: ["id", "name", "price", "created_at"],
  payments: ["id", "opd_id", "amount", "mode", "received_by", "payment_date", "bill_date", "is_bakaya", "kind", "created_at"],
  bills: ["id", "supplier", "bill_no", "date", "lines", "status", "created_at"],
  audit: ["id", "action", "detail", "by", "at", "created_at"],
  settings: ["id", "key", "value", "created_at"],
  employees: ["id", "name", "mobile", "pay_type", "amount", "deduct_absent", "active", "created_at"],
  attendance: ["id", "employee_id", "date", "status", "marked_by", "marked_at", "created_at"],
  employee_payments: ["id", "employee_id", "kind", "amount", "mode", "note", "payment_date", "created_at"],
};
export const SETTING_KEYS = ["low_days", "lead_days", "target_days", "return_days", "employee_hash", "opd_fee"];
export const EMPLOYEE_INSERT = ["medicines", "batches", "movements", "opd", "audit"];

export const memFailures = new Map<string, { count: number; until: number }>();


export const num = (v: unknown) => { const n = parseFloat(String(v ?? "")); return Number.isFinite(n) ? n : 0; };
export const round2 = (n: number) => Math.round(n * 100) / 100;
export function istDate(d = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
/* Split medicine payment: cash_amount + upi_amount. Purana
   amount/amount_received + payment_mode bhi chalta hai. Split
   bheja ho to legacy total usi ke barabar hona chahiye. */
export function splitPayment(body: Json, legacyTotal: unknown, legacyMode: unknown) {
  const hasCash = body.cash_amount !== undefined && body.cash_amount !== null && body.cash_amount !== "";
  const hasUpi = body.upi_amount !== undefined && body.upi_amount !== null && body.upi_amount !== "";
  const mode = ["cash", "upi"].includes(String(legacyMode || "")) ? String(legacyMode) : "cash";
  if (!hasCash && !hasUpi) {
    const total = round2(num(legacyTotal));
    return { cash: mode === "cash" ? total : 0, upi: mode === "upi" ? total : 0,
      total, mode, error: "" };
  }
  const cashRaw = hasCash ? Number(body.cash_amount) : 0;
  const upiRaw = hasUpi ? Number(body.upi_amount) : 0;
  if (!Number.isFinite(cashRaw) || !Number.isFinite(upiRaw) || cashRaw < 0 || upiRaw < 0)
    return { cash: 0, upi: 0, total: 0, mode, error: "Cash/UPI amount is not valid" };
  const cash = round2(cashRaw), upi = round2(upiRaw), total = round2(cash + upi);
  if (legacyTotal !== undefined && legacyTotal !== null && legacyTotal !== "" &&
      Math.abs(round2(num(legacyTotal)) - total) > 0.005)
    return { cash, upi, total, mode, error: "Cash + UPI total does not match received amount" };
  return { cash, upi, total,
    mode: cash > 0 && upi > 0 ? "cash+upi" : upi > 0 ? "upi" : "cash", error: "" };
}
/* v35 follow-up faisla compulsory: ya valid date, ya explicit
   no_followup flag. Purana client sirf follow_up_date bheje to bhi
   chalta hai (backward compat); dono na hon to refused. */
export function followUpChoice(body: Json) {
  const raw = String(body.follow_up_date || "").trim();
  if (raw) {
    const valid = /^\d{4}-\d{2}-\d{2}$/.test(raw) && !Number.isNaN(Date.parse(raw + "T00:00:00Z"));
    return valid ? { ok: true, date: raw as string | null, no: false, error: "" }
      : { ok: false, date: null as string | null, no: false, error: "Follow-up date is not valid" };
  }
  if (body.no_followup === true || body.follow_up_choice === "none")
    return { ok: true, date: null as string | null, no: true, error: "" };
  return { ok: false, date: null as string | null, no: false,
    error: "Select follow-up: No follow-up, 2, 3, 5, 7 days or date" };
}
export function dueOf(o: Json): number {
  // Manual owner entry: amount is the final amount the employee has
  // to collect, amount_paid is what the employee has collected.
  if (o.status === "manual") return Math.max(0, round2(num(o.amount) - num(o.amount_paid ?? o.amount)));
  if (o.bill_total === null || o.bill_total === undefined) return 0;
  return Math.max(0, round2(num(o.bill_total) - num(o.amount_paid)));
}
export function isWaiting(o: Json): boolean {
  if (o.status === "manual") return false;
  if (o.bill_total === null || o.bill_total === undefined) return true;
  // Fee-only bill with nothing clinical yet = employee entry still
  // waiting for the doctor, even though the fee is due in bakaya.
  return o.created_by === "employee" && num(o.bill_total) === num(o.fee) &&
    num(o.amount_paid) < num(o.fee) &&
    !(Array.isArray(o.items) && o.items.length) &&
    !(Array.isArray(o.investigations) && o.investigations.length) &&
    !o.complaint && !o.diagnosis;
}
export function statusOf(o: Json): string {
  if (o.status === "manual") return "manual";
  if (isWaiting(o)) return "waiting";
  const due = dueOf(o);
  if (due <= 0) return "paid";
  return num(o.amount_paid) > 0 ? "partial" : "billed";
}

/* ---------- small helpers ---------- */

export async function rest(url: string, key: string, path: string, opts: RequestInit = {}): Promise<unknown> {
  const r = await fetch(`${url}/rest/v1/${path}`, {
    ...opts,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
      ...(opts.headers || {}),
    },
  });
  if (!r.ok) {
    const text = await r.text().catch(() => "");
    // Keep column-missing errors recognisable so the app fallback works.
    throw new HttpError("Database error " + r.status + ": " + text.slice(0, 300), r.status === 404 ? 503 : 502);
  }
  const text = await r.text();
  return text ? JSON.parse(text) : null;
}

/* Fee aur medicine payment alag rows (kind fee/medicine).
   payments.kind column na ho (SQL pending) to bina kind insert —
   client purani rows ko pehle fee tak fee maan kar split karta hai. */
export async function insertPayment(url: string, key: string, payment: Json) {
  try {
    await rest(url, key, "payments", { method: "POST", body: JSON.stringify(payment) });
  } catch (e) {
    if (!/kind|column|schema cache/i.test(e instanceof Error ? e.message : "")) throw e;
    const { kind, ...restP } = payment;
    await rest(url, key, "payments", { method: "POST", body: JSON.stringify(restP) });
  }
}
export function validValue(v: unknown): boolean {
  if (v === null || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v) && Math.abs(v) < 1e12;
  if (typeof v === "string") return v.length <= 5000;
  if (Array.isArray(v)) return v.length <= 200 && v.every(validValue);
  if (typeof v === "object") {
    const entries = Object.entries(v as Json);
    return entries.length <= 30 && entries.every(([k, x]) => k.length <= 60 && validValue(x));
  }
  return false;
}

export function validUuid(value: unknown): string | null {
  const v = String(value || "").trim().toLowerCase();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v) ? v : null;
}

export function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function unb64url(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function fallbackHash(t: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return "fb" + (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function clientIp(req: Request): string {
  return (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
}

export class HttpError extends Error {
  status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

export function json(obj: unknown, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/* Patient visit count, counted by mobile number only (the identity).
   Records without a usable 10-digit mobile are never counted, and
   names are never used — a wrong count is worse than none. Two
   entries on the same day count as two visits. Employee receives
   only the count and the last visit date, never old complaint,
   diagnosis or history. */
export function normalizeMobile(v: unknown): string {
  const digits = String(v || "").replace(/\D/g, "");
  const last10 = digits.length > 10 ? digits.slice(-10) : digits;
  return last10.length === 10 ? last10 : "";
}
export function visitInfoFromRows(rows: Json[], mobile: unknown, excludeId = "") {
  const m = normalizeMobile(mobile);
  if (!m) return { visit_count: null, visit_no: null, last_visit_date: null, previous_visit_date: null };
  const mine = rows
    .filter((r) => normalizeMobile(r.mobile) === m)
    .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")) ||
      String(a.created_at || "").localeCompare(String(b.created_at || "")));
  const prev = excludeId ? mine.filter((r) => String(r.id) !== excludeId) : mine;
  const rank = excludeId ? mine.findIndex((r) => String(r.id) === excludeId) : -1;
  return {
    visit_count: mine.length,
    visit_no: rank >= 0 ? rank + 1 : null,
    last_visit_date: mine.length ? String(mine[mine.length - 1].date || "") || null : null,
    previous_visit_date: prev.length ? String(prev[prev.length - 1].date || "") || null : null,
  };
}
export async function fetchVisitInfo(url: string, key: string, mobile: unknown, excludeId = "") {
  if (!normalizeMobile(mobile)) return { visit_count: null, visit_no: null, last_visit_date: null, previous_visit_date: null };
  const rows = await rest(url, key, "opd?select=id,mobile,date,created_at") as Json[];
  return visitInfoFromRows(rows, mobile, excludeId);
}
export async function handleVisitInfo(url: string, key: string, body: Json) {
  const info = await fetchVisitInfo(url, key, body.mobile);
  return json({ ok: true, ...info,
    next_visit_no: info.visit_count === null ? null : info.visit_count + 1 });
}
