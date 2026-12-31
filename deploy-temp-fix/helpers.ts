// clinic-api split: FEFO deduction + investigations helpers.
import type { Role, Json } from "./shared.ts";
import { rest, validUuid, num, round2, istDate, HttpError, json } from "./shared.ts";

/* Deduct picked medicines FEFO (never expired), recording movements.
   With prices=true (app billing) allocations carry batch selling
   price; manual mode stores no price/amount at all. */
export async function deductPicked(url: string, key: string, o: Json, opdId: string, picked: Json[], role: Role, prices: boolean) {
  if (picked.length > 50) throw new HttpError("Too many medicines", 400);
  const items: Json[] = [];
  let medTotal = 0, priceMissing = 0;
  const deducted: Array<{ batchId: string; qty: number }> = [];
  try {
    for (const p of picked) {
      const mid = validUuid(p.medicine_id);
      const qtyWanted = num(p.qty);
      if (!mid || qtyWanted <= 0) throw new HttpError("Bad medicine line", 400);
      const meds = await rest(url, key, `medicines?select=id,name,strength&id=eq.${mid}`) as Json[];
      if (!meds[0]) throw new HttpError("Medicine not found", 404);
      const batches = await rest(url, key,
        `batches?select=*&medicine_id=eq.${mid}&order=expiry_date.asc`) as Json[];
      let left = qtyWanted, lineTotal = 0, given = 0;
      const allocations: Json[] = [];
      for (const b of batches) {
        if (left <= 0) break;
        const avail = num(b.qty_remaining);
        if (avail <= 0) continue;
        if (String(b.expiry_date) < istDate()) continue; // never use expired
        const take = Math.min(avail, left);
        left -= take; given += take;
        if (prices) {
          const price = b.selling_price === null || b.selling_price === undefined ? null : num(b.selling_price);
          if (price === null) priceMissing += 1;
          const amount = round2(take * (price || 0));
          lineTotal = round2(lineTotal + amount);
          allocations.push({ batch_id: b.id, batch_no: b.batch_no || "", qty: take, price, amount });
        } else {
          allocations.push({ batch_id: b.id, batch_no: b.batch_no || "", qty: take });
        }
        await rest(url, key, `batches?id=eq.${b.id}`, {
          method: "PATCH", body: JSON.stringify({ qty_remaining: avail - take }),
        });
        deducted.push({ batchId: String(b.id), qty: take });
        await rest(url, key, "movements", {
          method: "POST",
          body: JSON.stringify({
            id: crypto.randomUUID(), medicine_id: mid, batch_id: b.id, type: "opd",
            qty: take, date: o.date, note: o.patient_name || "", created_by: role,
            created_at: new Date().toISOString(), opd_id: opdId,
          }),
        });
      }
      medTotal = round2(medTotal + lineTotal);
      items.push({
        medicine_id: mid,
        name: String(meds[0].name || "") + (meds[0].strength ? " " + meds[0].strength : ""),
        qty: given, ...(p.dose ? { dose: String(p.dose).slice(0, 10) } : {}),
        ...(num(p.days) > 0 ? { days: num(p.days) } : {}),
        ...(left > 0 ? { short: left } : {}),
        ...(prices ? { amount: lineTotal } : {}), allocations,
      });
    }
  } catch (e) {
    // Best-effort rollback of batch quantities already deducted.
    for (const d of deducted) {
      try {
        const bs = await rest(url, key, `batches?select=qty_remaining&id=eq.${d.batchId}`) as Json[];
        if (bs[0]) await rest(url, key, `batches?id=eq.${d.batchId}`, {
          method: "PATCH", body: JSON.stringify({ qty_remaining: num(bs[0].qty_remaining) + d.qty }),
        });
      } catch { /* keep original error */ }
    }
    throw e;
  }
  return { items, medTotal, priceMissing };
}

/* v36 edit/resend: purani medicine quantity same batches me wapas,
   consumption movements hat jate hain — jaise kabhi kati hi nahi.
   Movement na mile (purana data) to item allocations se wapas,
   wo bhi na ho to sabse pehle expiry wale batch me. */
export async function reverseOpdStock(url: string, key: string, o: Json) {
  const restored = new Map<string, number>();
  const addBack = async (medicineId: string, batchId: string, qty: number) => {
    if (!(qty > 0)) return;
    let batch: Json | undefined;
    if (batchId) {
      const rows = await rest(url, key, `batches?select=*&id=eq.${batchId}`) as Json[];
      batch = rows[0];
    }
    if (!batch && medicineId) {
      const rows = await rest(url, key,
        `batches?select=*&medicine_id=eq.${medicineId}&order=expiry_date.asc`) as Json[];
      batch = rows.find((b) => String(b.expiry_date) >= istDate()) || rows[0];
    }
    if (!batch) return;
    await rest(url, key, `batches?id=eq.${batch.id}`, {
      method: "PATCH", body: JSON.stringify({ qty_remaining: num(batch.qty_remaining) + qty }),
    });
    restored.set(medicineId, (restored.get(medicineId) || 0) + qty);
  };
  const movements = await rest(url, key,
    `movements?select=*&opd_id=eq.${o.id}`) as Json[];
  for (const mv of movements) {
    if (mv.type !== "opd") continue;
    await addBack(String(mv.medicine_id || ""), String(mv.batch_id || ""), num(mv.qty));
    await rest(url, key, `movements?id=eq.${mv.id}`, { method: "DELETE" });
  }
  const items = Array.isArray(o.items) ? o.items as Json[] : [];
  for (const item of items) {
    const mid = String(item.medicine_id || "");
    if (!mid) continue;
    const allocs = Array.isArray(item.allocations) ? item.allocations as Json[] : [];
    const allocQty = allocs.reduce((x, a) => x + num(a.qty), 0);
    let left = Math.max(0, num(item.qty) - (restored.get(mid) || 0));
    if (left <= 0) continue;
    if (allocQty > 0 && !movements.length) {
      for (const a of allocs) {
        const take = Math.min(left, num(a.qty));
        await addBack(mid, String(a.batch_id || ""), take);
        left -= take;
        if (left <= 0) break;
      }
    }
    if (left > 0) await addBack(mid, "", left);
  }
}

/* Discount: only 0/10/15/20%. Final = billing - discount. */
export function discountCalc(billing: number, pct: number) {
  const discountAmount = Math.round(billing * pct) / 100;
  return { discountAmount, finalAmount: round2(billing - discountAmount) };
}

/* Preview total for direct entry: FEFO prices, no deduction.
   Returns only the total; per-medicine rates never leave server. */
export async function previewPickedTotal(url: string, key: string, picked: Json[]) {
  if (picked.length > 50) throw new HttpError("Too many medicines", 400);
  let medTotal = 0, priceMissing = 0;
  for (const p of picked) {
    const mid = validUuid(p.medicine_id); const qtyWanted = num(p.qty);
    if (!mid || qtyWanted <= 0) throw new HttpError("Bad medicine line", 400);
    const batches = await rest(url, key,
      `batches?select=qty_remaining,expiry_date,selling_price&medicine_id=eq.${mid}&order=expiry_date.asc`) as Json[];
    let left = qtyWanted;
    for (const b of batches) {
      if (left <= 0) break;
      const avail = num(b.qty_remaining);
      if (avail <= 0 || String(b.expiry_date) < istDate()) continue;
      const take = Math.min(avail, left); left -= take;
      const price = b.selling_price === null || b.selling_price === undefined ? null : num(b.selling_price);
      if (price === null) priceMissing += 1;
      medTotal = round2(medTotal + round2(take * (price || 0)));
    }
  }
  return { medTotal, priceMissing };
}

/* Investigations advised by the owner: name + price (price may be
   blank = advice only, counts Rs 0). The price is saved back to the
   investigations master list so it comes up next time. Employee
   never receives this breakup, only the bill total. Manual mode
   keeps names as advice only (no price, no master save). */
export async function saveInvestigations(url: string, key: string, rawInv: Json[], prices: boolean) {
  if (rawInv.length > 30) throw new HttpError("Too many investigations", 400);
  const investigations: Json[] = [];
  let invTotal = 0;
  for (const inv of rawInv) {
    const name = String(inv.name || "").trim().slice(0, 120);
    if (!name) continue;
    const price = !prices || inv.price === null || inv.price === undefined || inv.price === ""
      ? null : round2(Math.max(0, num(inv.price)));
    investigations.push({ name, price });
    invTotal = round2(invTotal + (price || 0));
    if (!prices) continue;
    try {
      const existing = await rest(url, key,
        `investigations?select=id,name&name=ilike.${encodeURIComponent(name)}`) as Json[];
      const found = existing.find((r) => String(r.name).toLowerCase() === name.toLowerCase());
      if (found) {
        if (price !== null) await rest(url, key, `investigations?id=eq.${found.id}`,
          { method: "PATCH", body: JSON.stringify({ price }) });
      } else {
        await rest(url, key, "investigations",
          { method: "POST", body: JSON.stringify({ id: crypto.randomUUID(), name, price }) });
      }
    } catch { /* master list save is best-effort; bill still stands */ }
  }
  return { investigations, invTotal };
}

/* Physical count — owner only. The owner counts the real stock on the
   shelf and sets each counted batch to today's actual quantity, so the
   app continues from today instead of old register consumption. Every
   change is written to history/audit (old -> new); nothing is deleted.
   Batches not sent stay exactly as they are. */
export async function handlePhysicalCount(url: string, key: string, role: Role, body: Json) {
  if (role !== "owner") return json({ error: "Physical count is owner only" }, 403);
  const raw = Array.isArray(body.counts) ? body.counts as Json[] : [];
  if (!raw.length || raw.length > 500) return json({ error: "Count at least one batch" }, 400);
  const wanted = new Map<string, number>();
  for (const c of raw) {
    const id = validUuid(c?.batch_id);
    const qty = c?.qty;
    if (!id || typeof qty !== "number" || !Number.isFinite(qty) || qty < 0 || qty > 1000000) {
      return json({ error: "Bad counted quantity" }, 400);
    }
    wanted.set(id, qty);
  }
  const ids = [...wanted.keys()];
  const batches = await rest(url, key,
    `batches?select=id,medicine_id,batch_no,qty_remaining&id=in.(${ids.join(",")})`) as Json[];
  if (batches.length !== ids.length) {
    return json({ error: "A counted batch was not found. Reload the app and try again." }, 400);
  }
  const meds = await rest(url, key, "medicines?select=id,name,strength") as Json[];
  const medName = new Map(meds.map((m) => [String(m.id),
    String(m.name || "Medicine") + (m.strength ? " " + m.strength : "")]));
  const changes = batches
    .filter((b) => num(b.qty_remaining) !== wanted.get(String(b.id)))
    .map((b) => ({
      batch_id: String(b.id), batch_no: String(b.batch_no || "—"),
      medicine: medName.get(String(b.medicine_id)) || "Medicine",
      old_qty: num(b.qty_remaining), new_qty: wanted.get(String(b.id)) as number,
    }))
    .sort((a, b) => a.medicine.localeCompare(b.medicine) || a.batch_no.localeCompare(b.batch_no));
  const done: typeof changes = [];
  try {
    for (const ch of changes) {
      await rest(url, key, `batches?id=eq.${ch.batch_id}`, {
        method: "PATCH", body: JSON.stringify({ qty_remaining: ch.new_qty }),
      });
      done.push(ch);
    }
  } catch (e) {
    // Best-effort rollback so a half-saved count does not stand.
    for (const ch of done) {
      try {
        await rest(url, key, `batches?id=eq.${ch.batch_id}`, {
          method: "PATCH", body: JSON.stringify({ qty_remaining: ch.old_qty }),
        });
      } catch { /* keep original error */ }
    }
    throw e;
  }
  let auditRow: Json | null = null;
  if (changes.length) {
    const [y, mo, d] = istDate().split("-");
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const detail = `Physical count ${Number(d)} ${months[Number(mo) - 1]} ${y} — ` +
      `${changes.length} batch${changes.length === 1 ? "" : "es"} updated. ` +
      changes.map((ch) => `${ch.medicine} batch ${ch.batch_no}: ${ch.old_qty} → ${ch.new_qty}`).join("; ");
    auditRow = {
      id: crypto.randomUUID(), action: "physical-count", detail, by: "owner",
      at: new Date().toISOString(), created_at: new Date().toISOString(),
    };
    await rest(url, key, "audit", { method: "POST", body: JSON.stringify(auditRow) });
  }
  return json({ ok: true, updated: changes.length, changes, audit: auditRow });
}
