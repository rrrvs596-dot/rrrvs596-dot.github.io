// clinic-api split file 3/4: OPD counter intake, billing, payments.
import type { Role, Json } from "./shared.ts";
import { json, rest, validValue, validUuid, num, round2, istDate, dueOf, statusOf, isWaiting, fetchVisitInfo, insertPayment, splitPayment, followUpChoice } from "./shared.ts";
import { deductPicked, saveInvestigations, previewPickedTotal, discountCalc, reverseOpdStock } from "./helpers.ts";

export const INTAKE_FIELDS = ["patient_name", "mobile", "address", "age", "sex", "bp", "pulse", "temp", "spo2", "weight", "date"];

export async function handleIntake(url: string, key: string, role: Role, settings: Map<string, string>, body: Json) {
  const raw = body.row as Json | null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return json({ error: "Bad data" }, 400);
  const clean: Json = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!INTAKE_FIELDS.includes(k)) return json({ error: "Field not allowed: " + k }, 400);
    if (!validValue(v)) return json({ error: "Bad value for " + k }, 400);
    clean[k] = v;
  }
  const name = String(clean.patient_name || "").trim();
  if (!name) return json({ error: "Patient name is required" }, 400);
  const date = istDate(); // v34 date lock: client date ignore, hamesha aaj (IST)
  const fee = Math.max(0, num(settings.get("opd_fee")) || 30);
  const feePaid = body.fee_paid === true; // Fee pehle collect, phir parcha owner ke paas
  const mode = ["cash", "upi"].includes(String(body.payment_mode || "")) ? String(body.payment_mode) : "cash";
  // Serial = next number for that date; retry on collision (unique index).
  for (let attempt = 0; attempt < 5; attempt++) {
    const rows = await rest(url, key, `opd?select=serial_no&date=eq.${date}`) as Json[];
    const serial = rows.reduce((m, r) => Math.max(m, num(r.serial_no)), 0) + 1;
    const row: Json = {
      id: crypto.randomUUID(), patient_name: name, mobile: String(clean.mobile || ""),
      address: String(clean.address || ""), age: clean.age ?? null, sex: String(clean.sex || ""),
      bp: String(clean.bp || ""), pulse: String(clean.pulse || ""), temp: String(clean.temp || ""),
      spo2: String(clean.spo2 || ""), weight: String(clean.weight || ""),
      date, serial_no: serial, fee, fee_paid: feePaid,
      bill_total: null, amount_paid: 0, amount: 0,
      payment_mode: feePaid ? mode : "", status: "waiting", items: [],
      complaint: "", diagnosis: "", created_by: role, created_at: new Date().toISOString(),
    };
    try {
      await rest(url, key, "opd", { method: "POST", body: JSON.stringify(row) });
    } catch (e) {
      if (attempt < 4 && /duplicate|unique|23505/i.test(e instanceof Error ? e.message : "")) continue;
      throw e;
    }
    let payment = null;
    if (feePaid && fee > 0) {
      payment = {
        id: crypto.randomUUID(), opd_id: row.id, amount: fee, mode, received_by: role, kind: "fee",
        payment_date: date, bill_date: date, is_bakaya: false,
        created_at: new Date().toISOString(),
      };
      await insertPayment(url, key, payment);
    }
    const visit = await fetchVisitInfo(url, key, row.mobile, String(row.id));
    return json({ ok: true, opd: row, payment, ...visit });
  }
  return json({ error: "Could not assign serial number, please try again" }, 409);
}

export async function handleFinalizeBill(url: string, key: string, role: Role, body: Json) {
  // Parcha workflow: employee Sends basic details, owner fills
  // medicine/bill/discount and Sends back. Employee then opens the
  // card, fills received/bakaya and Saves final (record_payment).
  if (role !== "owner") return json({ error: "Only owner can make the bill" }, 403);
  const opdId = validUuid(body.opd_id);
  if (!opdId) return json({ error: "Bad patient record" }, 400);
  const rows = await rest(url, key, `opd?select=*&id=eq.${opdId}`) as Json[];
  const o = rows[0];
  if (!o) return json({ error: "Patient record not found" }, 404);
  if (o.bill_total !== null && o.bill_total !== undefined && !isWaiting(o)) {
    return json({ error: "Bill already made for this patient" }, 409);
  }
  if (o.status === "manual") return json({ error: "This is a manual entry" }, 409);
  const manual = body.billing_mode === "manual";
  const discountPercent = body.discount_percent === undefined || body.discount_percent === null ? 0 : num(body.discount_percent);
  if (![0, 10, 15, 20].includes(discountPercent))
    return json({ error: "Discount must be 0%, 10%, 15% or 20%" }, 400);
  const fu = followUpChoice(body); // v35: owner Send par follow-up faisla compulsory
  if (!fu.ok) return json({ error: fu.error }, 400);
  const receivedNow = 0; // received is filled by employee after Send back
  const mode = ["cash", "upi"].includes(String(body.payment_mode || "")) ? String(body.payment_mode) : "cash";
  const alreadyPaid = round2(num(o.amount_paid));
  const picked = Array.isArray(body.items) ? body.items as Json[] : [];
  const rawInv = Array.isArray(body.investigations) ? body.investigations as Json[] : [];
  // Pre-check received against preview final BEFORE stock deduction.
  if (receivedNow > 0) {
    let billingPv: number;
    if (manual) billingPv = round2(Math.max(0, num(body.manual_total)));
    else {
      const pv = await previewPickedTotal(url, key, picked);
      const invPv = role === "owner" ? rawInv.reduce((x, i) => x + Math.max(0, num(i.price)), 0) : 0;
      billingPv = round2(pv.medTotal + invPv); // medicine bill, fee alag
    }
    const duePv = Math.max(0, round2(discountCalc(billingPv, discountPercent).finalAmount - alreadyPaid));
    if (receivedNow > duePv)
      return json({ error: "Received is more than the balance ₹" + duePv }, 400);
  }
  const { items, medTotal, priceMissing } = await deductPicked(url, key, o, opdId, picked, role, !manual);
  const { investigations, invTotal } = await saveInvestigations(url, key, role === "owner" ? rawInv : [], !manual);
  const patch: Json = {
    complaint: String(body.complaint || "").slice(0, 2000),
    diagnosis: String(body.diagnosis || "").slice(0, 2000),
    follow_up_date: fu.date,
    items, investigations,
  };
  let billingAmount: number, finalAmount: number, discountAmount: number;
  if (manual) {
    billingAmount = round2(Math.max(0, num(body.manual_total)));
    ({ discountAmount, finalAmount } = discountCalc(billingAmount, discountPercent));
    Object.assign(patch, { bill_total: null, status: "manual", amount: Math.max(finalAmount, alreadyPaid) });
  } else {
    billingAmount = round2(medTotal + invTotal); // medicine bill, fee alag
    ({ discountAmount, finalAmount } = discountCalc(billingAmount, discountPercent));
    patch.bill_total = finalAmount;
  }
  const dueBefore = Math.max(0, round2(finalAmount - alreadyPaid));
  const paidNow = Math.min(receivedNow, dueBefore);
  const amountPaid = round2(alreadyPaid + paidNow);
  Object.assign(patch, {
    amount_paid: amountPaid,
    payment_mode: paidNow > 0 ? mode : (o.payment_mode || ""),
    fee_paid: o.fee_paid === true,
  });
  if (!manual) patch.status = statusOf({ ...o, bill_total: finalAmount, amount_paid: amountPaid });
  else patch.amount = Math.max(finalAmount, amountPaid);
  let payment = null;
  if (paidNow > 0) {
    payment = { id: crypto.randomUUID(), opd_id: opdId, amount: paidNow, mode, kind: "medicine",
      received_by: role, payment_date: istDate(), bill_date: o.date,
      is_bakaya: istDate() > String(o.date), created_at: new Date().toISOString() };
    await insertPayment(url, key, payment);
  }
  try {
    await rest(url, key, `opd?id=eq.${opdId}`, { method: "PATCH", body: JSON.stringify({
      ...patch, billing_amount: billingAmount, discount_percent: discountPercent, discount_amount: discountAmount }) });
    Object.assign(patch, { billing_amount: billingAmount, discount_percent: discountPercent, discount_amount: discountAmount });
  } catch (e) {
    if (!/billing_amount|discount_|column|schema cache/i.test(e instanceof Error ? e.message : "")) throw e;
    await rest(url, key, `opd?id=eq.${opdId}`, { method: "PATCH", body: JSON.stringify(patch) });
  }
  const due = Math.max(0, round2(finalAmount - amountPaid));
  if (role === "employee") {
    const cleanItems = items.map((i) => { const { amount, allocations, ...restI } = i as Json; return restI; });
    return json({ ok: true, manual, payment, billing_amount: billingAmount,
      discount_percent: discountPercent, discount_amount: discountAmount,
      final_amount: finalAmount, due, med_total: 0, inv_total: 0, price_missing: priceMissing,
      opd: { ...o, ...patch, items: cleanItems,
        investigations: investigations.map((i) => ({ name: i.name })) } });
  }
  return json({ ok: true, manual, payment, billing_amount: billingAmount,
    discount_percent: discountPercent, discount_amount: discountAmount,
    final_amount: finalAmount, due, opd: { ...o, ...patch },
    med_total: manual ? 0 : medTotal, inv_total: manual ? 0 : invTotal, price_missing: priceMissing });
}

/* v36: bheja hua bill owner edit karke dobara bhej sakta hai.
   Employee ke paas sirf updated bill dikhega (wahi ek record hai,
   purana apne aap hat gaya). Stock: purani quantity same batches
   me wapas, nayi FEFO kate. Follow-up faisla dobara compulsory.
   Employee pehle hi received le chuka ho aur naya bill usse kam
   bane to kuch badle bina rok do — owner Received amount correct
   karke (amount_paid target) phir Send kare. Fee alag, chhuta nahi. */
const EDIT_FIELDS = ["patient_name", "mobile", "address", "age", "sex", "bp",
  "pulse", "temp", "spo2", "weight", "date"];
export async function handleEditResendBill(url: string, key: string, role: Role, body: Json) {
  if (role !== "owner") return json({ error: "Only owner can edit and resend the bill" }, 403);
  const opdId = validUuid(body.opd_id);
  if (!opdId) return json({ error: "Bad patient record" }, 400);
  const rows = await rest(url, key, `opd?select=*&id=eq.${opdId}`) as Json[];
  const o = rows[0];
  if (!o) return json({ error: "Patient record not found" }, 404);
  const manual = o.status === "manual";
  const billed = o.bill_total !== null && o.bill_total !== undefined;
  if (!manual && (!billed || isWaiting(o)))
    return json({ error: "Bill not sent yet" }, 409);
  const discountPercent = body.discount_percent === undefined || body.discount_percent === null
    ? num(o.discount_percent) : num(body.discount_percent);
  if (![0, 10, 15, 20].includes(discountPercent))
    return json({ error: "Discount must be 0%, 10%, 15% or 20%" }, 400);
  const fu = followUpChoice(body); // dobara compulsory, purana selected aata hai UI se
  if (!fu.ok) return json({ error: fu.error }, 400);
  const picked = Array.isArray(body.items) ? body.items as Json[] : [];
  const rawInv = Array.isArray(body.investigations) ? body.investigations as Json[] : [];
  const alreadyPaid = round2(num(o.amount_paid));
  const targetPaid = body.amount_paid === undefined || body.amount_paid === null
    ? alreadyPaid : round2(num(body.amount_paid));
  if (!(targetPaid >= 0)) return json({ error: "Bad received amount" }, 400);
  // Patient details (owner profile edit) — allowlist, valid values only.
  const detailPatch: Json = {};
  const rawDetail = (body.details && typeof body.details === "object" && !Array.isArray(body.details))
    ? body.details as Json : {};
  for (const [k, v] of Object.entries(rawDetail)) {
    if (!EDIT_FIELDS.includes(k)) return json({ error: "Field not allowed: " + k }, 400);
    if (!validValue(v)) return json({ error: "Bad value for " + k }, 400);
    detailPatch[k] = v;
  }
  if ("patient_name" in detailPatch && !String(detailPatch.patient_name || "").trim())
    return json({ error: "Patient name is required" }, 400);
  // Naya final pehle preview se — stock chhune se pehle har rok.
  let billingPv: number;
  if (manual) billingPv = round2(Math.max(0, num(body.manual_total ?? o.billing_amount ?? o.amount)));
  else {
    for (const p of picked) { // medicine hai ya nahi, reverse se pehle pakka
      const mid = validUuid(p.medicine_id);
      if (!mid || !(num(p.qty) > 0)) return json({ error: "Bad medicine line" }, 400);
      const meds = await rest(url, key, `medicines?select=id&id=eq.${mid}`) as Json[];
      if (!meds[0]) return json({ error: "Medicine not found" }, 404);
    }
    const medPv = await previewEditTotal(url, key, o, picked);
    const invPv = rawInv.reduce((x, i) => x + Math.max(0, num(i.price)), 0);
    billingPv = round2(medPv + invPv); // medicine bill, fee alag
  }
  const finalPv = discountCalc(billingPv, discountPercent).finalAmount;
  if (targetPaid > finalPv)
    return json({ error: `Received ₹${targetPaid} is more than new final ₹${finalPv}. Correct received amount first.`,
      received: targetPaid, final_amount: finalPv, excess: round2(targetPaid - finalPv) }, 409);
  // Ab stock: purana wapas, naya FEFO kate.
  await reverseOpdStock(url, key, o);
  const { items, medTotal, priceMissing } = await deductPicked(url, key, o, opdId, picked, role, !manual);
  const { investigations, invTotal } = await saveInvestigations(url, key, rawInv, !manual);
  const billingAmount = manual ? billingPv : round2(medTotal + invTotal);
  const { discountAmount, finalAmount } = discountCalc(billingAmount, discountPercent);
  const patch: Json = {
    ...detailPatch,
    complaint: String(body.complaint ?? o.complaint ?? "").slice(0, 2000),
    diagnosis: String(body.diagnosis ?? o.diagnosis ?? "").slice(0, 2000),
    follow_up_date: fu.date, items, investigations,
    amount_paid: targetPaid, fee_paid: o.fee_paid === true,
  };
  if (manual) Object.assign(patch, { bill_total: null, status: "manual",
    amount: Math.max(finalAmount, targetPaid) });
  else Object.assign(patch, { bill_total: finalAmount, amount: targetPaid,
    status: statusOf({ ...o, bill_total: finalAmount, amount_paid: targetPaid }) });
  try {
    await rest(url, key, `opd?id=eq.${opdId}`, { method: "PATCH", body: JSON.stringify({
      ...patch, billing_amount: billingAmount, discount_percent: discountPercent,
      discount_amount: discountAmount }) });
    Object.assign(patch, { billing_amount: billingAmount,
      discount_percent: discountPercent, discount_amount: discountAmount });
  } catch (e) {
    if (!/billing_amount|discount_|column|schema cache/i.test(e instanceof Error ? e.message : "")) throw e;
    await rest(url, key, `opd?id=eq.${opdId}`, { method: "PATCH", body: JSON.stringify(patch) });
  }
  // Received target badla ho to medicine payment rows usi hisaab se;
  // fee rows kabhi nahi chhute.
  if (targetPaid !== alreadyPaid) await adjustMedicinePayments(url, key, o, targetPaid);
  const due = Math.max(0, round2(finalAmount - targetPaid));
  return json({ ok: true, manual, resent: true, billing_amount: billingAmount,
    discount_percent: discountPercent, discount_amount: discountAmount,
    final_amount: finalAmount, due, price_missing: priceMissing,
    opd: { ...o, ...patch } });
}

/* Edit preview: purani quantity wapas aane ke baad jo stock hoga,
   usi par FEFO price — taaki received>final wali rok sahi lage. */
async function previewEditTotal(url: string, key: string, o: Json, picked: Json[]) {
  const back = new Map<string, number>(); // batch_id -> wapas aane wali qty
  const items = Array.isArray(o.items) ? o.items as Json[] : [];
  for (const item of items) {
    const allocs = Array.isArray(item.allocations) ? item.allocations as Json[] : [];
    for (const a of allocs)
      if (a.batch_id) back.set(String(a.batch_id), (back.get(String(a.batch_id)) || 0) + num(a.qty));
  }
  if (!back.size) {
    const movements = await rest(url, key, `movements?select=*&opd_id=eq.${o.id}`) as Json[];
    for (const mv of movements)
      if (mv.type === "opd" && mv.batch_id)
        back.set(String(mv.batch_id), (back.get(String(mv.batch_id)) || 0) + num(mv.qty));
  }
  let medTotal = 0;
  const used = new Map<string, number>();
  for (const p of picked) {
    const mid = validUuid(p.medicine_id);
    let left = num(p.qty);
    const batches = await rest(url, key,
      `batches?select=*&medicine_id=eq.${mid}&order=expiry_date.asc`) as Json[];
    for (const b of batches) {
      if (left <= 0) break;
      if (String(b.expiry_date) < istDate()) continue;
      const avail = num(b.qty_remaining) + (back.get(String(b.id)) || 0)
        - (used.get(String(b.id)) || 0);
      if (avail <= 0) continue;
      const take = Math.min(avail, left);
      left -= take;
      used.set(String(b.id), (used.get(String(b.id)) || 0) + take);
      const price = b.selling_price === null || b.selling_price === undefined
        ? 0 : num(b.selling_price);
      medTotal = round2(medTotal + round2(take * price));
    }
  }
  return medTotal;
}

/* Medicine received ko target tak le jao: zyada ho to owner payment
   row jodo, kam ho to sabse nayi rows se ghatao. Fee rows alag. */
async function adjustMedicinePayments(url: string, key: string, o: Json, target: number) {
  const allPays = await rest(url, key,
    `payments?select=*&opd_id=eq.${o.id}&order=created_at.asc`) as Json[];
  let legacyFeeLeft = num(o.fee);
  const pays: Json[] = [];
  for (const r of allPays) {
    if (r.kind === "fee") continue;
    if (r.kind === "medicine") { pays.push(r); continue; }
    const feePart = Math.min(legacyFeeLeft, num(r.amount));
    legacyFeeLeft = round2(legacyFeeLeft - feePart);
    const medPart = round2(num(r.amount) - feePart);
    if (medPart > 0) pays.push({ ...r, amount: medPart, _feePart: feePart });
  }
  const paidSum = round2(pays.reduce((x, r) => x + num(r.amount), 0));
  const diff = round2(target - paidSum);
  if (diff > 0) {
    await insertPayment(url, key, {
      id: crypto.randomUUID(), opd_id: o.id, amount: diff, mode: "cash", kind: "medicine",
      received_by: "owner", payment_date: istDate(), bill_date: o.date,
      is_bakaya: istDate() > String(o.date), created_at: new Date().toISOString() });
  } else if (diff < 0) {
    let left = -diff;
    for (const r of [...pays].reverse()) {
      if (left <= 0) break;
      const cut = Math.min(left, num(r.amount));
      const next = round2(num(r.amount) - cut + num(r._feePart));
      if (next <= 0) await rest(url, key, `payments?id=eq.${r.id}`, { method: "DELETE" });
      else await rest(url, key, `payments?id=eq.${r.id}`,
        { method: "PATCH", body: JSON.stringify({ amount: next }) });
      left = round2(left - cut);
    }
  }
}

/* v37 result mark: Cured/Partial/Not better/No return pichhli
   visit par, date auto. Cured/No return par follow-up hat jata
   hai; Partial/Not better mark-only par naam list me rehta hai
   (nayi visit ban gayi ho to client clear_followup bhejta hai).
   Owner+employee dono mark kar sakte hain (phone par bataya gaya
   result employee bhi dal sakta hai). Result columns na hon to
   audit fallback — app tootta nahi, SQL baad me chal sakta hai. */
const RESULTS = ["cured", "partial", "not_better", "no_return"];
export async function handleMarkResult(url: string, key: string, role: Role, body: Json) {
  const opdId = validUuid(body.opd_id);
  if (!opdId) return json({ error: "Bad patient record" }, 400);
  const result = String(body.result || "");
  if (!RESULTS.includes(result)) return json({ error: "Select result" }, 400);
  const note = String(body.note || "").slice(0, 500);
  const rows = await rest(url, key, `opd?select=id,patient_name,follow_up_date&id=eq.${opdId}`) as Json[];
  if (!rows[0]) return json({ error: "Patient record not found" }, 404);
  const clearFu = body.clear_followup === true || result === "cured" || result === "no_return";
  const date = istDate();
  const patch: Json = { result, result_date: date, result_note: note };
  if (clearFu) patch.follow_up_date = null;
  try {
    await rest(url, key, `opd?id=eq.${opdId}`, { method: "PATCH", body: JSON.stringify(patch) });
    return json({ ok: true, result, result_date: date, follow_up_cleared: clearFu });
  } catch (e) {
    if (!/result|column|schema cache|PGRST204/i.test(e instanceof Error ? e.message : "")) throw e;
    // Column abhi nahi hai: audit me record + follow-up clear alag se.
    if (clearFu) {
      try {
        await rest(url, key, `opd?id=eq.${opdId}`, { method: "PATCH",
          body: JSON.stringify({ follow_up_date: null }) });
      } catch (_) { /* follow_up_date column purana hai, ye chalega */ }
    }
    await rest(url, key, "audit", { method: "POST", body: JSON.stringify({
      id: crypto.randomUUID(), action: "result", by: role,
      at: new Date().toISOString(), created_at: new Date().toISOString(),
      detail: JSON.stringify({ opd_id: opdId, result, date, note }) }) });
    return json({ ok: true, result, result_date: date, follow_up_cleared: clearFu, fallback: true });
  }
}

export async function handleRecordPayment(url: string, key: string, role: Role, body: Json) {
  // Owner and employee both can receive (owner direction 30 Dec 2026).
  const opdId = validUuid(body.opd_id);
  if (!opdId) return json({ error: "Bad patient record" }, 400);
  const split = splitPayment(body, body.amount, body.payment_mode);
  if (split.error) return json({ error: split.error }, 400);
  const amount = split.total;
  if (!(amount > 0)) return json({ error: "Enter the amount received" }, 400);
  const mode = split.mode === "cash+upi" ? "cash" : split.mode; // fee ke liye single mode
  const rows = await rest(url, key, `opd?select=*&id=eq.${opdId}`) as Json[];
  const o = rows[0];
  if (!o) return json({ error: "Patient record not found" }, 404);
  const manual = o.status === "manual";
  const billed = o.bill_total !== null && o.bill_total !== undefined;
  const payDate = istDate();
  if (body.kind === "fee") {
    // Fee alag collect: medicine received/bakaya nahi badalta.
    if (o.fee_paid === true) return json({ error: "Fee is already paid" }, 409);
    if (amount > num(o.fee)) return json({ error: "Amount is more than the fee ₹" + num(o.fee) }, 400);
    const feePayment = {
      id: crypto.randomUUID(), opd_id: opdId, amount, mode, received_by: role, kind: "fee",
      payment_date: payDate, bill_date: o.date, is_bakaya: payDate > String(o.date),
      created_at: new Date().toISOString(),
    };
    await insertPayment(url, key, feePayment);
    await rest(url, key, `opd?id=eq.${opdId}`, { method: "PATCH",
      body: JSON.stringify({ fee_paid: amount >= num(o.fee) }) });
    return json({ ok: true, payment: feePayment, due: dueOf(o), status: o.status,
      opd: { id: opdId, patient_name: o.patient_name, serial_no: o.serial_no ?? null,
        date: o.date, fee: num(o.fee), fee_paid: amount >= num(o.fee), bill_total: o.bill_total ?? null,
        amount_paid: num(o.amount_paid), payment_mode: o.payment_mode || "", status: o.status } });
  }
  if (!manual && (!billed || isWaiting(o)))
    return json({ error: "Bill not sent yet" }, 409);
  const fu = followUpChoice(body); // v35: employee final Save par bhi faisla compulsory
  if (!fu.ok) return json({ error: fu.error }, 400);
  const maxDue = dueOf(o);
  if (maxDue <= 0) return json({ error: billed || manual ? "This bill is already paid" : "Fee is already paid" }, 409);
  if (amount > maxDue) return json({ error: "Amount is more than the balance ₹" + maxDue }, 400);
  // Split: Cash aur UPI alag-alag payment rows, ek hi Save me.
  const payments: Json[] = [];
  for (const part of [{ amount: split.cash, mode: "cash" }, { amount: split.upi, mode: "upi" }]) {
    if (!(part.amount > 0)) continue;
    const row = {
      id: crypto.randomUUID(), opd_id: opdId, amount: part.amount, mode: part.mode,
      received_by: role, kind: "medicine",
      payment_date: payDate, bill_date: o.date, is_bakaya: payDate > String(o.date),
      created_at: new Date().toISOString(),
    };
    await insertPayment(url, key, row);
    payments.push(row);
  }
  const payment = payments[0];
  const amountPaid = round2(num(o.amount_paid) + amount);
  const patch: Json = {
    amount_paid: amountPaid, amount: manual ? num(o.amount) : amountPaid, payment_mode: split.mode,
    fee_paid: o.fee_paid === true, follow_up_date: fu.date,
  };
  patch.status = manual ? "manual" : statusOf({ ...o, amount_paid: amountPaid });
  await rest(url, key, `opd?id=eq.${opdId}`, { method: "PATCH", body: JSON.stringify(patch) });
  const due = manual ? Math.max(0, round2(num(o.amount) - amountPaid))
    : Math.max(0, round2(num(o.bill_total) - amountPaid));
  return json({ ok: true, payment, payments, cash_amount: split.cash, upi_amount: split.upi, due, status: patch.status,
    opd: { id: opdId, patient_name: o.patient_name, serial_no: o.serial_no ?? null,
      date: o.date, fee: num(o.fee), fee_paid: patch.fee_paid, bill_total: o.bill_total ?? null,
      amount_paid: amountPaid, payment_mode: split.mode, status: patch.status,
      follow_up_date: fu.date } });
}


/* Save-final lock: employee ka saved received amount unchangeable
   hai (mutate opd/payments employee ke liye band, record_payment
   sirf bacha bakaya naya payment jodta hai, purani row nahi badalta).
   Request change sirf owner ko notify karta hai — koi description
   ya amount-change nahi. Amount correction sirf owner karega
   (correct_received). */
function parseAuditDetail(a: Json): Json {
  try { const d = JSON.parse(String(a.detail || "{}")); return d && typeof d === "object" ? d : {}; }
  catch { return {}; }
}
export async function handleChangeRequest(url: string, key: string, role: Role, body: Json) {
  if (role !== "employee") return json({ error: "Only employee sends change request" }, 403);
  const opdId = validUuid(body.opd_id);
  if (!opdId) return json({ error: "Bad patient record" }, 400);
  // Notify only: description/note nahi liya jata.
  const rows = await rest(url, key, `opd?select=*&id=eq.${opdId}`) as Json[];
  const o = rows[0];
  if (!o) return json({ error: "Patient record not found" }, 404);
  const pays = await rest(url, key, `payments?select=id&opd_id=eq.${opdId}`) as Json[];
  if (!(num(o.amount_paid) > 0 || pays.length))
    return json({ error: "Save final first" }, 409);
  const auditRows = await rest(url, key, "audit?select=*&order=created_at.asc") as Json[];
  const decided = new Set(auditRows
    .filter((a) => a.action === "change-approved" || a.action === "change-rejected")
    .map((a) => String(parseAuditDetail(a).req_id || "")));
  const pending = auditRows.some((a) => a.action === "change-request" &&
    String(parseAuditDetail(a).opd_id || "") === opdId && !decided.has(String(a.id)));
  if (pending) return json({ error: "Request already sent" }, 409);
  const row = { id: crypto.randomUUID(), action: "change-request", by: role,
    at: new Date().toISOString(), created_at: new Date().toISOString(),
    detail: JSON.stringify({ opd_id: opdId, patient_name: o.patient_name }) };
  await rest(url, key, "audit", { method: "POST", body: JSON.stringify(row) });
  return json({ ok: true, request: row });
}
export async function handleChangeDecision(url: string, key: string, role: Role, body: Json) {
  if (role !== "owner") return json({ error: "Only owner approves change" }, 403);
  const reqId = validUuid(body.req_id);
  if (!reqId) return json({ error: "Bad request" }, 400);
  const rows = await rest(url, key, `audit?select=*&id=eq.${reqId}`) as Json[];
  const req = rows[0];
  if (!req || req.action !== "change-request") return json({ error: "Request not found" }, 404);
  const auditRows = await rest(url, key, "audit?select=*&order=created_at.asc") as Json[];
  if (auditRows.some((a) => (a.action === "change-approved" || a.action === "change-rejected") &&
      String(parseAuditDetail(a).req_id || "") === reqId))
    return json({ error: "Already decided" }, 409);
  const approve = body.approve === true;
  const row = { id: crypto.randomUUID(), action: approve ? "change-approved" : "change-rejected",
    by: role, at: new Date().toISOString(), created_at: new Date().toISOString(),
    detail: JSON.stringify({ req_id: reqId, opd_id: parseAuditDetail(req).opd_id || "" }) };
  await rest(url, key, "audit", { method: "POST", body: JSON.stringify(row) });
  return json({ ok: true, approved: approve });
}

export async function handleCorrectReceived(url: string, key: string, role: Role, body: Json) {
  // Sirf owner saved received amount correct kar sakta hai.
  if (role !== "owner") return json({ error: "Only owner can change amount" }, 403);
  const opdId = validUuid(body.opd_id);
  if (!opdId) return json({ error: "Bad patient record" }, 400);
  const target = round2(num(body.amount_paid));
  if (!(target >= 0)) return json({ error: "Bad amount" }, 400);
  const rows = await rest(url, key, `opd?select=*&id=eq.${opdId}`) as Json[];
  const o = rows[0];
  if (!o) return json({ error: "Patient record not found" }, 404);
  const finalAmt = o.status === "manual" ? num(o.amount)
    : (o.bill_total === null || o.bill_total === undefined ? 0 : num(o.bill_total));
  if (target > finalAmt) return json({ error: "Received is more than final amount ₹" + finalAmt }, 400);
  await adjustMedicinePayments(url, key, o, target);
  const patch: Json = { amount_paid: target, fee_paid: o.fee_paid === true,
    amount: o.status === "manual" ? num(o.amount) : target };
  if (o.status !== "manual" && o.bill_total !== null && o.bill_total !== undefined)
    patch.status = statusOf({ ...o, amount_paid: target });
  await rest(url, key, `opd?id=eq.${opdId}`, { method: "PATCH", body: JSON.stringify(patch) });
  return json({ ok: true, amount_paid: target, due: Math.max(0, round2(finalAmt - target)) });
}
