// clinic-api split file 4/4: request handler, session response, data load, mutate.
// The ONLY door to the database; see clinic-api/index.ts header for the full note.
import type { Role, Json } from "./shared.ts";
import { CORS, SESSION_MS, FIELDS, SETTING_KEYS, EMPLOYEE_INSERT, json, rest, validValue, validUuid, sha256Hex, clientIp, HttpError, num, istDate, dueOf, statusOf, visitInfoFromRows, handleVisitInfo } from "./shared.ts";
import { getSettings, verifyCredential, makeToken, verifyToken, lockedSeconds, noteFailure, clearFailures } from "./auth.ts";
import { handleIntake, handleFinalizeBill, handleRecordPayment, handleChangeRequest, handleChangeDecision, handleCorrectReceived, handleEditResendBill, handleMarkResult } from "./billing.ts";
import { handleDirectEntry, handleDirectTotal } from "./direct.ts";
import { handleMarkAttendance, handleAttendanceStatus } from "./staff.ts";
import { handlePhysicalCount } from "./helpers.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  try {
    const url = (Deno.env.get("SUPABASE_URL") || "").replace(/\/$/, "");
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    if (!url || !key) return json({ error: "Secure setup incomplete" }, 503);
    const body = await req.json().catch(() => null) as Json | null;
    if (!body) return json({ error: "Bad request" }, 400);
    const action = String(body.action || "");

    if (action === "status") {
      const s = await getSettings(url, key);
      return json({ ok: true, owner_set: !!s.get("owner_hash") });
    }

    if (action === "login" || action === "setup") {
      const ipHash = await sha256Hex("ip:" + clientIp(req));
      const locked = await lockedSeconds(url, key, ipHash);
      if (locked > 0) return json({ error: "Too many wrong attempts. Please try again later.", retry_after: locked }, 429);
      const credential = typeof body.credential === "string" ? body.credential : "";
      if (credential.length < 4 || credential.length > 128) {
        await noteFailure(url, key, ipHash);
        return json({ error: "Wrong password/PIN" }, 401);
      }
      const settings = await getSettings(url, key);
      if (action === "setup") {
        if (settings.get("owner_hash")) return json({ error: "Owner password is already set" }, 409);
        const hash = await sha256Hex(credential);
        await rest(url, key, "settings", { method: "POST", body: JSON.stringify({ key: "owner_hash", value: hash }) });
        settings.set("owner_hash", hash);
        await clearFailures(url, key, ipHash);
        return await sessionResponse(url, key, "owner", settings);
      }
      const role = await verifyCredential(credential, settings);
      if (!role) {
        await noteFailure(url, key, ipHash);
        return json({ error: "Wrong password/PIN" }, 401);
      }
      await clearFailures(url, key, ipHash);
      return await sessionResponse(url, key, role, settings);
    }

    // Everything below needs a valid session token.
    const auth = await verifyToken(url, key, String(body.session_token || ""));
    if (!auth) return json({ error: "Session expired. Please log in again." }, 401);
    const { role, settings } = auth;

    if (action === "load") return await sessionResponse(url, key, role, settings);
    if (action === "mutate") return await handleMutate(url, key, role, body);
    if (action === "intake") return await handleIntake(url, key, role, settings, body);
    if (action === "finalize_bill") return await handleFinalizeBill(url, key, role, body);
    if (action === "record_payment") return await handleRecordPayment(url, key, role, body);
    if (action === "change_request") return await handleChangeRequest(url, key, role, body);
    if (action === "change_decision") return await handleChangeDecision(url, key, role, body);
    if (action === "correct_received") return await handleCorrectReceived(url, key, role, body);
    if (action === "edit_resend_bill") return await handleEditResendBill(url, key, role, body);
    if (action === "mark_result") return await handleMarkResult(url, key, role, body);
    if (action === "direct_entry") return await handleDirectEntry(url, key, role, settings, body);
    if (action === "direct_total") return await handleDirectTotal(url, key, role, settings, body);
    if (action === "visit_info") return await handleVisitInfo(url, key, body);
    if (action === "mark_attendance") return await handleMarkAttendance(url, key, role, body);
    if (action === "attendance_status") return await handleAttendanceStatus(url, key, body);
    if (action === "physical_count") {
      if (role !== "owner") return json({ error: "Physical count is owner only" }, 403);
      return await handlePhysicalCount(url, key, role, body);
    }
    if (action === "delete_medicine") return await handleDeleteMedicine(url, key, role, body);
    return json({ error: "Bad action" }, 400);
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    return json({ error: e instanceof Error ? e.message : "Server error" }, status);
  }
});

async function sessionResponse(url: string, key: string, role: Role, settings: Map<string, string>) {
  const data = await loadData(url, key, role, settings);
  const exp = Date.now() + SESSION_MS;
  const token = await makeToken(key, role, settings, exp);
  return json({ ok: true, role, session_token: token, expires_at: exp, data });
}

async function loadData(url: string, key: string, role: Role, settings: Map<string, string>) {
  const get = async (t: string) =>
    await rest(url, key, `${t}?select=*&order=created_at.asc`) as Json[];
  const settingRows = await rest(url, key, "settings?select=id,key,value") as Array<{ id: string; key: string; value: string | null }>;
  const safeSettings = settingRows
    .filter((r) => SETTING_KEYS.includes(r.key) && r.key !== "employee_hash")
    .map((r) => ({ id: r.id, key: r.key, value: r.value || "" }));
  safeSettings.push({ key: "employee_set", value: settings.get("employee_hash") ? "1" : "" });
  if (role === "owner") {
    const [medicines, batches, movements, opd, bills, audit, payments, investigations, employees, attendance, employeePayments] = await Promise.all(
      ["medicines", "batches", "movements", "opd", "bills", "audit", "payments", "investigations", "employees", "attendance", "employee_payments"].map(get),
    );
    return { medicines, batches, movements, opd: opd.map((o) => ({ ...o, status: statusOf(o) })), bills, audit, payments, investigations, employees, attendance, employee_payments: employeePayments, settings: safeSettings };
  }
  // Employee: full patient card/history (visits, medicines, payment,
  // bakaya, follow-up) as the owner directed; only rates stay hidden
  // (item amounts/allocations, investigation prices, batch prices).
  const [medicines, batches, movements, opd, payments, employees, audit] = await Promise.all(
    ["medicines", "batches", "movements", "opd", "payments", "employees", "audit"].map(get),
  );
  const cleanOpd = opd.map((o) => { const vi = visitInfoFromRows(opd, o.mobile, String(o.id)); return {
    ...o, status: statusOf(o),
    amount_to_collect: dueOf(o),
    items: (Array.isArray(o.items) ? o.items : []).map((i: Json) => ({
      medicine_id: i.medicine_id || "", name: String(i.name || ""), qty: num(i.qty),
      ...(i.dose ? { dose: String(i.dose) } : {}),
      ...(num(i.days) > 0 ? { days: num(i.days) } : {}),
      ...(num(i.short) > 0 ? { short: num(i.short) } : {}),
    })),
    investigations: (Array.isArray(o.investigations) ? o.investigations : [])
      .map((i: Json) => ({ name: String(i.name || "") })).filter((i) => i.name),
    prescription_photo: o.prescription_photo ? "1" : "",
    visit_count: vi.visit_count, visit_no: vi.visit_no, previous_visit_date: vi.previous_visit_date,
  }; });
  return {
    medicines: medicines.map((m) => ({ ...m, mrp: null })),
    batches: batches.map((b) => ({ ...b, purchase_rate: null, selling_price: null })),
    movements: movements.map((m) => ({ ...m, note: "" })),
    opd: cleanOpd, bills: [], audit: audit.filter((a) => String(a.action || "").startsWith("change-") || a.action === "result"), payments, investigations: [],
    employees: employees.filter((e) => e.active !== false).map((e) => ({ id: e.id, name: e.name })),
    attendance: [], employee_payments: [], settings: safeSettings,
  };
}

/* Owner-only medicine delete: batches go with the medicine
   (FK cascade), usage movements keep history with medicine_id
   set null. Audit row written here so it cannot be skipped. */
async function handleDeleteMedicine(url: string, key: string, role: Role, body: Json) {
  if (role !== "owner") return json({ error: "Delete medicine is owner only" }, 403);
  const id = validUuid(body.medicine_id);
  if (!id) return json({ error: "Bad medicine" }, 400);
  const rows = await rest(url, key, `medicines?select=id,name,strength&id=eq.${id}`) as Json[];
  if (!rows[0]) return json({ error: "Medicine not found" }, 404);
  const batches = await rest(url, key, `batches?select=id&medicine_id=eq.${id}`) as Json[];
  await rest(url, key, `batches?medicine_id=eq.${id}`, { method: "DELETE" });
  await rest(url, key, `medicines?id=eq.${id}`, { method: "DELETE" });
  const now = new Date().toISOString();
  await rest(url, key, "audit", { method: "POST", body: JSON.stringify({
    id: crypto.randomUUID(), action: "delete",
    detail: `Medicine deleted: ${rows[0].name}${rows[0].strength ? " " + rows[0].strength : ""} (${batches.length} batch${batches.length === 1 ? "" : "es"})`,
    by: role, at: now, created_at: now }) });
  return json({ ok: true, deleted_batches: batches.length });
}

async function handleMutate(url: string, key: string, role: Role, body: Json) {
  const op = String(body.op || "");
  const table = String(body.table || "");
  if (!FIELDS[table] || !["insert", "update", "delete"].includes(op)) {
    return json({ error: "Not allowed" }, 403);
  }
  if (role === "employee") {
    const ok = (op === "insert" && EMPLOYEE_INSERT.includes(table)) ||
      (op === "update" && table === "batches");
    if (!ok) return json({ error: "Not allowed for employee" }, 403);
  }
  if (table === "settings" && op === "delete") return json({ error: "Not allowed" }, 403);

  if (op === "delete") {
    const id = validUuid(body.id);
    if (!id) return json({ error: "Bad record" }, 400);
    await rest(url, key, `${table}?id=eq.${id}`, { method: "DELETE" });
    return json({ ok: true });
  }

  const raw = (op === "insert" ? body.row : body.patch) as Json | null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return json({ error: "Bad data" }, 400);
  const clean: Json = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!FIELDS[table].includes(k)) return json({ error: "Field not allowed: " + k }, 400);
    if (!validValue(v)) return json({ error: "Bad value for " + k }, 400);
    clean[k] = v;
  }
  if (!Object.keys(clean).length) return json({ error: "Nothing to save" }, 400);

  if (role === "employee") {
    if (op === "update") {
      const keys = Object.keys(clean);
      if (keys.length !== 1 || keys[0] !== "qty_remaining") {
        return json({ error: "Employee can only change batch quantity" }, 403);
      }
      // Usage deduction only: the employee may reduce a batch quantity,
      // never raise it or reset it to a counted figure. Setting stock
      // to today's actual quantity (physical count) is owner only.
      const batchId = validUuid(body.id);
      if (!batchId) return json({ error: "Bad record" }, 400);
      const rows = await rest(url, key,
        `batches?select=id,qty_remaining&id=eq.${batchId}`) as Json[];
      if (!rows[0]) return json({ error: "Batch not found" }, 404);
      const nextQty = clean.qty_remaining;
      if (typeof nextQty !== "number" || !Number.isFinite(nextQty) ||
          nextQty < 0 || nextQty > num(rows[0].qty_remaining)) {
        return json({ error: "Employee can only reduce batch quantity for usage. Physical count is owner only." }, 403);
      }
    }
    if (op === "insert" && table === "batches") { clean.purchase_rate = null; clean.selling_price = null; }
    if (op === "insert" && table === "medicines") clean.mrp = null;
    if (op === "insert" && table === "opd") {
      // Employee OPD writes go through the intake action (serial number
      // and fee are assigned on the server); direct inserts are refused
      // so a crafted request cannot set bill amounts.
      return json({ error: "Use patient intake" }, 403);
    }
  }
  /* v36: owner ke liye kuch band nahi — employee jo edit kar sakta
     hai wo owner bhi kar sakta hai, payment approve bhi owner ki
     side se hota hai (record_payment dono role ke liye khula hai).
     Employee par purani rok waisi hi hai. */
  if ("created_by" in clean || table === "batches" || table === "movements" || table === "opd") {
    if (op === "insert" && FIELDS[table].includes("created_by")) clean.created_by = role;
  }
  if (table === "audit" && op === "insert") clean.by = role;
  if (table === "settings") {
    const k = String(clean.key || "");
    if (op === "insert" && !SETTING_KEYS.includes(k)) return json({ error: "Setting not allowed" }, 403);
    if (k === "employee_hash" && !/^([0-9a-f]{64}|fb[0-9a-f]{16})$/.test(String(clean.value || ""))) {
      return json({ error: "Bad PIN value" }, 400);
    }
  }
  if (op === "insert" && clean.id !== undefined && !validUuid(clean.id)) {
    return json({ error: "Bad record id" }, 400);
  }

  if (op === "insert" && table === "settings") {
    // Upsert by key so resetting the employee PIN replaces the old hash.
    await rest(url, key, "settings?on_conflict=key", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=representation" },
      body: JSON.stringify(clean),
    });
  } else if (op === "insert") {
    await rest(url, key, table, { method: "POST", body: JSON.stringify(clean) });
  } else {
    const id = validUuid(body.id);
    if (!id) return json({ error: "Bad record" }, 400);
    if (table === "settings") {
      // Never let a settings update rename a key into owner_hash etc.
      delete clean.key;
      if (!Object.keys(clean).length) return json({ error: "Nothing to save" }, 400);
    }
    await rest(url, key, `${table}?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(clean) });
  }
  return json({ ok: true });
}


