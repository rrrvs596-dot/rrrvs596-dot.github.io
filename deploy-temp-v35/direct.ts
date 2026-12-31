// clinic-api split file 5/5: direct entry (old way), manual or app billing.
import type { Role, Json } from "./shared.ts";
import { json, rest, validValue, num, round2, istDate, statusOf, fetchVisitInfo, insertPayment, splitPayment, followUpChoice } from "./shared.ts";
import { deductPicked, saveInvestigations, previewPickedTotal, discountCalc } from "./helpers.ts";

const DIRECT_FIELDS = ["patient_name", "mobile", "address", "age", "sex", "bp", "pulse", "temp", "spo2", "weight", "date"];
export async function handleDirectEntry(url: string, key: string, role: Role, settings: Map<string, string>, body: Json) {
  const raw = body.row as Json | null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return json({ error: "Bad data" }, 400);
  const clean: Json = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!DIRECT_FIELDS.includes(k)) return json({ error: "Field not allowed: " + k }, 400);
    if (!validValue(v)) return json({ error: "Bad value for " + k }, 400);
    clean[k] = v;
  }
  const name = String(clean.patient_name || "").trim();
  if (!name) return json({ error: "Patient name is required" }, 400);
  const date = istDate(); // v34 date lock: client date ignore, hamesha aaj (IST)
  const appBilling = body.billing_mode === "app";
  const picked = Array.isArray(body.items) ? body.items as Json[] : [];
  const split = splitPayment(body, body.amount_received, body.payment_mode);
  if (split.error) return json({ error: split.error }, 400);
  if (split.cash < 0 || split.upi < 0) return json({ error: "Cash/UPI amount is not valid" }, 400);
  const received = split.total;
  const mode = split.mode;
  const feeMode = ["cash", "upi"].includes(String(body.fee_payment_mode || body.payment_mode || ""))
    ? String(body.fee_payment_mode || body.payment_mode) : "cash";
  const fee = Math.max(0, num(settings.get("opd_fee")) || 30);
  const feePaid = body.fee_paid === true; // fee alag, medicine bill me nahi
  const manualTotal = round2(Math.max(0, num(body.manual_total ?? received)));
  const discountPercent = body.discount_percent === undefined || body.discount_percent === null ? 0 : num(body.discount_percent);
  if (![0, 10, 15, 20].includes(discountPercent))
    return json({ error: "Discount must be 0%, 10%, 15% or 20%" }, 400);
  const fu = followUpChoice(body); // v35: direct entry me follow-up faisla compulsory
  if (!fu.ok) return json({ error: fu.error }, 400);
  if (!appBilling && received > discountCalc(manualTotal, discountPercent).finalAmount)
    return json({ error: "Paid amount is more than the final amount ₹" + discountCalc(manualTotal, discountPercent).finalAmount }, 400);
  if (appBilling && received > 0) {
    const pv = await previewPickedTotal(url, key, picked);
    const invPv = role === "owner" && Array.isArray(body.investigations)
      ? (body.investigations as Json[]).reduce((x, i) => x + Math.max(0, num(i.price)), 0) : 0;
    const finalPv = discountCalc(round2(pv.medTotal + invPv), discountPercent).finalAmount;
    if (received > finalPv)
      return json({ error: "Paid amount is more than the final amount ₹" + finalPv }, 400);
  }
  // Serial = next number for that date, same as intake.
  let row: Json | null = null;
  for (let attempt = 0; attempt < 5 && !row; attempt++) {
    const rows = await rest(url, key, `opd?select=serial_no&date=eq.${date}`) as Json[];
    const serial = rows.reduce((m, r) => Math.max(m, num(r.serial_no)), 0) + 1;
    const candidate: Json = {
      id: crypto.randomUUID(), patient_name: name, mobile: String(clean.mobile || ""),
      address: String(clean.address || ""), age: clean.age ?? null, sex: String(clean.sex || ""),
      bp: String(clean.bp || ""), pulse: String(clean.pulse || ""), temp: String(clean.temp || ""),
      spo2: String(clean.spo2 || ""), weight: String(clean.weight || ""),
      date, serial_no: serial, fee, fee_paid: false, bill_total: null,
      amount_paid: 0, amount: 0, payment_mode: "", status: "waiting", items: [],
      complaint: String(body.complaint || "").slice(0, 2000),
      diagnosis: String(body.diagnosis || "").slice(0, 2000),
      follow_up_date: fu.date,
      created_by: role, created_at: new Date().toISOString(),
    };
    try {
      await rest(url, key, "opd", { method: "POST", body: JSON.stringify(candidate) });
      row = candidate;
    } catch (e) {
      if (attempt < 4 && /duplicate|unique|23505/i.test(e instanceof Error ? e.message : "")) continue;
      throw e;
    }
  }
  if (!row) return json({ error: "Could not assign serial number, please try again" }, 409);
  const opdId = String(row.id);
  const { items, medTotal, priceMissing } = await deductPicked(url, key, row, opdId, picked, role, appBilling);
  const rawInv = role === "owner" && Array.isArray(body.investigations) ? body.investigations as Json[] : [];
  const { investigations, invTotal } = await saveInvestigations(url, key, rawInv, appBilling);
  const patch: Json = { items, investigations };
  const payments: Json[] = [];
  let billingAmount = 0, discountAmount = 0, finalAmount = 0;
  if (appBilling) {
    billingAmount = round2(medTotal + invTotal); // medicine bill, fee alag
    ({ discountAmount, finalAmount } = discountCalc(billingAmount, discountPercent));
    const billTotal = finalAmount;
    if (received > billTotal) throw new Error("Paid amount is more than the final amount ₹" + billTotal);
    const paidNow = received;
    Object.assign(patch, {
      bill_total: billTotal, amount_paid: paidNow, amount: paidNow,
      payment_mode: paidNow > 0 ? mode : "", fee_paid: feePaid,
    });
    patch.status = statusOf({ ...row, bill_total: billTotal, amount_paid: paidNow });
  } else {
    // Manual: employee direct entry amount is money the employee
    // received. Owner manual amount is the final amount the employee
    // still has to collect (amount_paid stays 0).
    if (false) {
    } else {
      // Employee manual: manual_total is billing amount, discount
      // gives final amount, amount_received paid now, rest bakaya.
      billingAmount = manualTotal;
      ({ discountAmount, finalAmount } = discountCalc(billingAmount, discountPercent));
      Object.assign(patch, {
        bill_total: null, status: "manual", amount_paid: received, amount: finalAmount,
        payment_mode: received > 0 ? mode : "", fee_paid: feePaid,
      });
    }
  }
  // Split medicine payment: Cash/UPI alag rows, ek hi Save me.
  for (const part of [{ amount: split.cash, mode: "cash" }, { amount: split.upi, mode: "upi" }]) {
    if (!(part.amount > 0)) continue;
    const row = { id: crypto.randomUUID(), opd_id: opdId, amount: part.amount, mode: part.mode,
      kind: "medicine", received_by: role, payment_date: date, bill_date: date,
      is_bakaya: false, created_at: new Date().toISOString() };
    await insertPayment(url, key, row);
    payments.push(row);
  }
  const payment = payments[0] || null;
  let feePayment = null;
  if (feePaid && fee > 0) {
    feePayment = { id: crypto.randomUUID(), opd_id: opdId, amount: fee, mode: feeMode, kind: "fee",
      received_by: role, payment_date: date, bill_date: date,
      is_bakaya: false, created_at: new Date().toISOString() };
    await insertPayment(url, key, feePayment);
  }
  try {
    await rest(url, key, `opd?id=eq.${opdId}`, { method: "PATCH", body: JSON.stringify({
      ...patch, billing_amount: billingAmount, discount_percent: discountPercent, discount_amount: discountAmount }) });
    Object.assign(patch, { billing_amount: billingAmount, discount_percent: discountPercent, discount_amount: discountAmount });
  } catch (e) {
    if (!/billing_amount|discount_|column|schema cache/i.test(e instanceof Error ? e.message : "")) throw e;
    // Discount columns not added yet (supabase/discount.sql): bill
    // still saves with final amount; discount noted in audit/history.
    await rest(url, key, `opd?id=eq.${opdId}`, { method: "PATCH", body: JSON.stringify(patch) });
    if (discountPercent > 0) {
      try { await rest(url, key, "audit", { method: "POST", body: JSON.stringify({
        id: crypto.randomUUID(), action: "discount",
        detail: `${name} billing ₹${billingAmount} discount ${discountPercent}% (-₹${discountAmount}) final ₹${finalAmount}`,
        by: role, at: new Date().toISOString(), created_at: new Date().toISOString() }) }); } catch { /* note only */ }
    }
  }
  const full = { ...row, ...patch };
  const visit = await fetchVisitInfo(url, key, row.mobile, opdId);
  if (role === "employee") {
    // Sanitized: no items, diagnosis, complaint, investigations, prices.
    const due = appBilling ? Math.max(0, round2(num(patch.bill_total) - num(patch.amount_paid))) : Math.max(0, round2(num(patch.amount) - num(patch.amount_paid)));
    return json({ ok: true, manual: !appBilling, payment, payments, cash_amount: split.cash, upi_amount: split.upi, fee_payment: feePayment, ...visit,
      billing_amount: billingAmount, discount_percent: discountPercent,
      discount_amount: discountAmount, final_amount: finalAmount,
      price_missing: appBilling ? priceMissing : 0, med_total: 0, inv_total: 0, due,
      opd: { id: opdId, patient_name: name, mobile: row.mobile, date, serial_no: row.serial_no,
        fee, fee_paid: feePaid,
        bill_total: patch.bill_total ?? null, amount_paid: num(patch.amount_paid),
        amount: num(patch.amount), follow_up_date: row.follow_up_date ?? null,
        status: patch.status, created_by: role } });
  }
  return json({ ok: true, manual: !appBilling, opd: full, payment, fee_payment: feePayment, ...visit,
    billing_amount: billingAmount, discount_percent: discountPercent,
    discount_amount: discountAmount, final_amount: finalAmount,
    med_total: appBilling ? medTotal : 0, inv_total: appBilling ? invTotal : 0, price_missing: priceMissing });
}


export async function handleDirectTotal(url: string, key: string, role: Role, settings: Map<string, string>, body: Json) {
  const picked = Array.isArray(body.items) ? body.items as Json[] : [];
  const discountPercent = body.discount_percent === undefined || body.discount_percent === null ? 0 : num(body.discount_percent);
  if (![0, 10, 15, 20].includes(discountPercent))
    return json({ error: "Discount must be 0%, 10%, 15% or 20%" }, 400);
  const fee = Math.max(0, num(settings.get("opd_fee")) || 30);
  const { medTotal, priceMissing } = await previewPickedTotal(url, key, picked);
  const billingAmount = round2(medTotal); // medicine bill, fee alag return hota hai
  const { discountAmount, finalAmount } = discountCalc(billingAmount, discountPercent);
  return json({ ok: true, fee, total: billingAmount, billing_amount: billingAmount,
    discount_percent: discountPercent, discount_amount: discountAmount,
    final_amount: finalAmount, price_missing: priceMissing });
}
