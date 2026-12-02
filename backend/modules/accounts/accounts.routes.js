"use strict";

const crypto = require("crypto");
const { validateOpeningInvoice, validateCollection, buildStatement, buildCollectionReport, buildOutstandingReport, buildAgeingReport, buildHandoverReport, validateSplitCollection, NO_PHOTO } = require("./accounts.domain");

function createAccountsRoutes(config) {
  const URL = String(config.url || "").replace(/\/+$/, "");
  const KEY = config.key || "";
  const fetchImpl = config.fetch || fetch;
  const db = config.db;
  const send = config.send;
  const body = config.body;
  const customerLookup = config.customerLookup;
  const canAccessCustomer = config.canAccessCustomer || (() => true);
  const canBill = config.canBill;
  const canCollect = config.canCollect;
  const canEditInvoice = config.canEditInvoice || (() => false);
  const isSuperAdmin = config.isSuperAdmin || (() => false);
  const planInvoiceOwner = config.planInvoiceOwner || (() => null);
  const planStopFor = config.planStopFor || (() => null);
  // Sales and Delivery employees must attach a bill photo to every OLD credit bill. The bill from today's delivery plan
  // is exempt here because only the screen knows whether it was left on Pay Later (the photo is asked only for that).
  function requireOldBillPhotos(session, customerCode, invoiceRows, allocations) {
    if (session.role !== "sales" && session.role !== "worker") return;
    const byId = {};
    for (const r of invoiceRows || []) byId[r.id] = r;
    for (const a of allocations) {
      if (a.evidencePath !== NO_PHOTO) continue;
      const inv = byId[a.invoiceId];
      if (session.role === "worker" && inv && planStopFor(session, customerCode, inv.invoice_no)) continue;
      throw new Error("A bill photo is required for old credit bills. Take the photo and try again.");
    }
  }
  // Saves the NEWEST bill photo on the invoice. The earlier photo is kept in history (gm_accounts_invoice_photos); nothing is deleted.
  async function setInvoicePhoto(invoiceId, evidencePath, byId) {
    const path = String(evidencePath || "").trim();
    if (!path || path === NO_PHOTO) return null;
    if (!/^accounts\/evidence\/[0-9a-f-]{36}\.(jpg|png|webp)$/i.test(path) || !files || !files.has(path)) throw new Error("Upload and verify the bill photo first.");
    return rpc("gm_accounts_set_invoice_photo", { p_invoice_id: invoiceId, p_evidence_path: path, p_changed_by: String(byId || "").slice(0, 80) });
  }
  // Same, but never stops the payment that is being saved: a failure is only logged.
  async function setInvoicePhotoSafe(invoiceId, evidencePath, byId) {
    try { await setInvoicePhoto(invoiceId, evidencePath, byId); }
    catch (e) { console.error("Invoice photo update (" + invoiceId + "):", e && e.message); }
  }
  const notifyAdmin = config.notifyAdmin || (() => {});
  const logEvent = (session, text) => {
    try { if (config.logEvents) config.logEvents(session, [{ type: "accounts", text }]); } catch (e) {}
  };
  const inr = (n) => "\u20b9" + Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 });
  // Tells the office a payment was recorded (it then waits for approval).
  function notifyCollection(session, customer, total, methodLabel) {
    try {
      const who = String(session.name || config.employeeName(session.id) || "Employee");
      const shop = String(customer.name || customer.shopName || "Customer");
      notifyAdmin("collection", "Payment collected: " + inr(total) + " (" + methodLabel + ") - " + shop, who + " collected " + inr(total) + " by " + methodLabel + " from " + shop + ". It is waiting for approval.", who);
      logEvent(session, "Collected " + inr(total) + " (" + methodLabel + ") from " + shop);
    } catch (e) {}
  }
  const employeeExists = config.employeeExists || (() => false);
  const files = config.files;
  const MAX_EVIDENCE = 5 * 1024 * 1024;
  function parseImage(input) {
    const match = input && typeof input.data === "string" &&
      /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(input.data);
    if (!match) throw new Error("Upload a JPG, PNG or WEBP invoice photo.");
    if (match[2].length > Math.ceil((MAX_EVIDENCE + 2) / 3) * 4 + 8) throw new Error("Invoice photo exceeds 5 MB.");
    const buffer = Buffer.from(match[2], "base64");
    if (!buffer.length || buffer.length > MAX_EVIDENCE) throw new Error("Invoice photo exceeds 5 MB.");
    const mime = match[1];
    const valid = mime === "image/jpeg"
      ? buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
      : mime === "image/png"
        ? buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
        : buffer.length >= 12 && buffer.toString("ascii",0,4) === "RIFF" && buffer.toString("ascii",8,12) === "WEBP";
    if (!valid) throw new Error("The uploaded file does not match its image format.");
    return { buffer, mime, ext: mime === "image/jpeg" ? "jpg" : mime === "image/png" ? "png" : "webp" };
  }
  function sendEvidence(res, bytes, ext) {
    const mime = ext === "jpg" ? "image/jpeg" : ext === "png" ? "image/png" : "image/webp";
    res.writeHead(200, { "Content-Type": mime, "Content-Length": bytes.length, "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff" });
    res.end(bytes);
  }

  // Short-lived read cache: the same read asked again within a few seconds (several people opening dashboards, or one page
  // asking twice) is answered from memory and shares one database call. Every write goes through rpc(), which empties the
  // cache before and after, so a balance never shows an old value after an approval, handover or closing.
  const READ_CACHE_MS = 10000, readCache = new Map(), SUMMARY_CACHE_MS = 20000, summaryCache = new Map();
  async function rest(path) {
    const hit = readCache.get(path);
    let data;
    if (hit && hit.exp > Date.now()) data = await hit.p;
    else {
      const p = (async () => {
        const response = await fetchImpl(URL + "/rest/v1/" + path, {
          headers: { apikey: KEY, Authorization: "Bearer " + KEY },
        });
        if (!response.ok) throw new Error("Accounts database read failed (" + response.status + ").");
        return response.json();
      })();
      const entry = { p, exp: Date.now() + READ_CACHE_MS };
      readCache.set(path, entry);
      p.catch(() => { if (readCache.get(path) === entry) readCache.delete(path); });
      if (readCache.size > 300) for (const k of readCache.keys()) { readCache.delete(k); if (readCache.size <= 200) break; }
      data = await p;
    }
    return structuredClone(data); // a fresh copy each time, so one caller can never change another caller's data
  }
  // Reads every row of a query. The database returns at most 1000 rows per request, so a balance added up from a single
  // request would be wrong once there are more than 1000 entries. The query must include an "order=" so the pages line up.
  async function restAll(path) {
    const rows = [];
    for (let offset = 0; offset < 500000; offset += 1000) {
      const page = await rest(path + "&limit=1000&offset=" + offset);
      rows.push(...page);
      if (page.length < 1000) break;
    }
    return rows;
  }
  // Debit/credit totals per account and employee, added up by the database (replaces downloading every journal line).
  function ledgerTotals(accounts, employeeId) {
    return rpc("gm_accounts_ledger_totals", { p_accounts: accounts, p_employee_id: employeeId || null });
  }
  // One page of rows plus the total number of matching rows (for "Showing 1 to 25 of 137").
  async function restPage(path, offset, limit) {
    const response = await fetchImpl(URL + "/rest/v1/" + path + "&limit=" + limit + "&offset=" + offset, {
      headers: { apikey: KEY, Authorization: "Bearer " + KEY, Prefer: "count=exact" },
    });
    if (!response.ok) throw new Error("Accounts database read failed (" + response.status + ").");
    const rows = await response.json();
    const range = response.headers && response.headers.get ? String(response.headers.get("content-range") || "") : "";
    const total = /\/(\d+)$/.test(range) ? Number(/\/(\d+)$/.exec(range)[1]) : offset + rows.length;
    return { rows, total };
  }
  async function rpc(name, args) {
    const isRead = name === "gm_accounts_ledger_totals" || name === "gm_accounts_collection_stats" || name === "gm_accounts_invoice_paid"; // reads: they must not wipe the caches
    if (!isRead) { readCache.clear(); summaryCache.clear(); }
    const response = await fetchImpl(URL + "/rest/v1/rpc/" + name, {
      method: "POST",
      headers: { apikey: KEY, Authorization: "Bearer " + KEY, "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
    if (!response.ok) {
      const message = await response.text().catch(() => "");
      const error = new Error(message.slice(0, 500) || "Accounts operation failed.");
      error.status = response.status;
      throw error;
    }
    const out = await response.json();
    if (!isRead) { readCache.clear(); summaryCache.clear(); }
    return out;
  }
  // When an employee re-submits a collection the office sent back (status correction_requested), the old row must be closed,
  // otherwise it stays on the Home banner and red count forever and shows next to the new one. It is marked "reversed":
  // it was never approved, so nothing was posted to the ledger, and "reversed" rows are hidden from the history and ignored
  // by every balance check. Only the employee's OWN rows still waiting for correction are touched, and a failure here is
  // logged but never undoes the new collection that was already saved.
  async function closeCorrection(session, correctsId) {
    try {
      const id = String(correctsId || "").trim();
      if (!/^[0-9a-f-]{36}$/i.test(id)) return;
      const me = encodeURIComponent(String(session.id));
      const headers = { apikey: KEY, Authorization: "Bearer " + KEY };
      readCache.clear();
      const found = await fetchImpl(URL + "/rest/v1/gm_accounts_collections?select=id,visit_ref&id=eq." + id + "&collected_by=eq." + me + "&status=eq.correction_requested", { headers });
      if (!found.ok) throw new Error("lookup failed (" + found.status + ")");
      const row = (await found.json())[0];
      if (!row) return; // already closed, not theirs, or not waiting for correction
      const scope = row.visit_ref ? "visit_ref=eq." + encodeURIComponent(row.visit_ref) : "id=eq." + id;
      const done = await fetchImpl(URL + "/rest/v1/gm_accounts_collections?" + scope + "&collected_by=eq." + me + "&status=eq.correction_requested", {
        method: "PATCH",
        headers: Object.assign({ "Content-Type": "application/json", Prefer: "return=minimal" }, headers),
        body: JSON.stringify({ status: "reversed" }),
      });
      if (!done.ok) throw new Error("update failed (" + done.status + ")");
      readCache.clear(); summaryCache.clear();
      logEvent(session, "Re-submitted a collection that needed correction (old record " + id + " closed)");
    } catch (e) {
      readCache.clear(); summaryCache.clear();
      console.error("Accounts close correction:", e && e.message);
    }
  }
  // Message raised by our own database functions (shown to the admin), or "" for anything else.
  function dbMessage(e) {
    try { const j = JSON.parse(String(e && e.message || "")); if (j && j.code === "P0001" && j.message) return String(j.message).slice(0, 200); } catch (_) {}
    return "";
  }
  function fail(res, error) {
    const detail = String(error && error.message || "");
    console.error("Accounts operation failed:", error && error.status ? "[" + error.status + "] " : "", detail.slice(0, 400));
    const status = error && error.status === 409 || /outstanding|allocation exceeds|not pending|already inspected/i.test(detail) ? 409 : 400;
    // Our own validation messages (not database errors) are safe and useful to show, so the person knows what to fix.
    const known = !(error && error.status) && /^(A |An |Allocate|Choose|Collection|Each|Enter|Every|Upload|Customer|Active|The payment|Outstanding|Original)/.test(detail);
    return send(res, status, { error: known ? detail : status === 409 ? "The financial record changed. Refresh and try again." : "Unable to complete the Accounts operation. Check the submitted details. [" + detail.slice(0, 200) + "]" });
  }
  function handle(req, res, url, session) {
    const p = url.pathname;
    const invoiceMatch = /^\/api\/accounts\/customers\/([^/]+)\/invoices$/.exec(p);
    if (!p.startsWith("/api/accounts/")) return false;
    if (!session) { send(res, 401, { error: "Please sign in." }); return true; }
    if (!URL || !KEY) { send(res, 503, { error: "Accounts database is not configured. Configure Supabase and apply the reviewed Accounts migration in staging." }); return true; }

    if (req.method === "POST" && p === "/api/accounts/evidence") {
      if (!files || (!canBill(session) && !canCollect(session))) { send(res, 403, { error: "Accounts evidence upload permission required." }); return true; }
      body(req, (err, input) => {
        if (err) return send(res, 400, { error: "Invalid evidence upload." });
        try {
          const parsed = parseImage(input);
          const token = crypto.randomUUID();
          const evidencePath = "accounts/evidence/" + token + "." + parsed.ext;
          files.put(evidencePath, parsed.buffer, parsed.mime)
            .then(() => send(res, 201, { ok: true, evidencePath, evidenceUrl: "/api/accounts/evidence/" + token }))
            .catch((e) => { console.error("Accounts evidence save:", e.message); send(res, 500, { error: "Unable to save invoice evidence." }); });
        } catch (e) { send(res, 400, { error: e.message }); }
      }, 8 * 1024 * 1024);
      return true;
    }

    // Bill history of one invoice: every bill photo it has had (newest first), plus each payment with its photo. Read only.
    const photoHistMatch = /^\/api\/accounts\/invoices\/([0-9a-f-]{36})\/photo-history$/i.exec(p);
    if (req.method === "GET" && photoHistMatch) {
      if (!canBill(session) && !canCollect(session)) { send(res, 403, { error: "Customer Accounts permission required." }); return true; }
      const histId = photoHistMatch[1].toLowerCase();
      const evUrlH = (v) => (!v || v === NO_PHOTO ? null : "/api/accounts/evidence/" + (String(v).split("/").pop() || "").replace(/\.(jpg|png|webp)$/i, ""));
      const nameOfH = (id) => { if (!id) return ""; const n = config.employeeName(String(id)); return n && n !== "Employee" ? n : String(id); };
      (async () => {
        const found = await rest("gm_accounts_invoices?select=id,customer_code,customer_name_snapshot,invoice_no,invoice_date,evidence_path,created_by,created_at&id=eq." + encodeURIComponent(histId) + "&limit=1");
        const inv = found[0];
        if (!inv || !canAccessCustomer(session, inv.customer_code)) { send(res, 404, { error: "Invoice not found." }); return; }
        let changes = [];
        try { changes = await rest("gm_accounts_invoice_photos?select=old_path,new_path,changed_by,changed_at&invoice_id=eq." + encodeURIComponent(inv.id) + "&order=changed_at.asc"); } catch (e) { changes = []; } // table is added by SQL phase 13
        const photos = [];
        const firstPath = changes.length ? changes[0].old_path : inv.evidence_path;
        if (evUrlH(firstPath)) photos.push({ url: evUrlH(firstPath), by: nameOfH(inv.created_by), at: inv.created_at, kind: "original" });
        for (const c of changes) if (evUrlH(c.new_path)) photos.push({ url: evUrlH(c.new_path), by: nameOfH(c.changed_by), at: c.changed_at, kind: "replaced" });
        photos.reverse();
        const allocs = await rest("gm_accounts_collection_allocations?select=id,amount,evidence_path,collection_id&invoice_id=eq." + encodeURIComponent(inv.id) + "&order=id");
        const colIds = Array.from(new Set(allocs.map((x) => x.collection_id)));
        const cols = colIds.length ? await rest("gm_accounts_collections?select=id,method,status,received_at,paid_on,collected_by,collector_name_snapshot&id=in.(" + colIds.join(",") + ")") : [];
        const colById = {};
        for (const c of cols) colById[c.id] = c;
        const payments = allocs.map((a) => {
          const c = colById[a.collection_id] || {};
          return { amount: Number(a.amount || 0), method: c.method || "", status: c.status || "", at: c.received_at || null, paidOn: c.paid_on || null, by: c.collector_name_snapshot || nameOfH(c.collected_by), url: evUrlH(a.evidence_path) };
        }).sort((x, y) => String(y.at || "").localeCompare(String(x.at || "")));
        send(res, 200, { ok: true, invoice: { invoiceNo: inv.invoice_no, customerName: inv.customer_name_snapshot, invoiceDate: inv.invoice_date }, photos, payments });
      })().catch((e) => fail(res, e));
      return true;
    }

    // Pay Later with nothing received: save the new bill photo on the existing invoice (the earlier photo stays in history).
    const invPhotoMatch = /^\/api\/accounts\/invoices\/([0-9a-f-]{36})\/photo$/i.exec(p);
    if (req.method === "POST" && invPhotoMatch) {
      if (!files || !canCollect(session)) { send(res, 403, { error: "Collection permission required." }); return true; }
      const photoInvId = invPhotoMatch[1].toLowerCase();
      body(req, (err, input) => {
        if (err || !input || typeof input !== "object") return send(res, 400, { error: "Invalid request." });
        if (!String(input.evidencePath || "").trim()) return send(res, 400, { error: "Upload the bill photo first." });
        rest("gm_accounts_invoices?select=id,customer_code,invoice_no&id=eq." + encodeURIComponent(photoInvId) + "&limit=1").then((rows) => {
          const inv = rows[0];
          if (!inv || !canAccessCustomer(session, inv.customer_code)) { send(res, 404, { error: "Invoice not found." }); return null; }
          if (session.role === "worker" && !config.isActiveDeliveryWorker(session.id)) { send(res, 403, { error: "Active Delivery employee account required." }); return null; }
          return setInvoicePhoto(inv.id, input.evidencePath, session.id).then((out) => {
            logEvent(session, "Updated bill photo of invoice #" + inv.invoice_no);
            send(res, 200, { ok: true, result: out });
          });
        }).catch((e) => { if (e && !e.status && /^Upload/.test(e.message || "")) send(res, 400, { error: e.message }); else fail(res, e); });
      }, 8 * 1024);
      return true;
    }

    // A bill on today's Daily plan that is not in Accounts yet: the first cash collection creates it (amount comes from the plan).
    if (req.method === "POST" && p === "/api/accounts/delivery-invoice") {
      if (!files || !canCollect(session)) { send(res, 403, { error: "Collection permission required." }); return true; }
      body(req, (err, input) => {
        if (err || !input || typeof input !== "object") return send(res, 400, { error: "Invalid request." });
        try {
          const customerCode = String(input.customerCode || "").trim();
          const invoiceNo = String(input.invoiceNo || "").trim();
          const customer = customerCode ? customerLookup(customerCode) : null;
          if (!customer || !invoiceNo || !canAccessCustomer(session, customerCode)) return send(res, 404, { error: "Customer not found." });
          const stop = planStopFor(session, customerCode, invoiceNo);
          if (!stop) return send(res, 403, { error: "This invoice is not on your plan for today." });
          const amount = Math.round(Number(stop.amount)); // whole rupees: the bill is rounded off to the nearest rupee
          if (!(amount > 0)) return send(res, 400, { error: "This bill has no amount on the plan." });
          let evidencePath = String(input.evidencePath || "").trim();
          if (!evidencePath) evidencePath = NO_PHOTO; // a photo is optional here; the screen asks for one only for pay-later bills
          else if (!/^accounts\/evidence\/[0-9a-f-]{36}\.(jpg|png|webp)$/i.test(evidencePath) || !files.has(evidencePath))
            return send(res, 400, { error: "Upload the bill photo first." });
          const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
          rest("gm_accounts_invoices?select=id,customer_code,customer_name_snapshot&invoice_no=eq." + encodeURIComponent(invoiceNo) + "&limit=10").then((rows) => {
            const same = rows.find((x) => x.customer_code === customerCode);
            if (same) return setInvoicePhotoSafe(same.id, evidencePath, session.id).then(() => same.id);
            if (rows.length) {
              send(res, 409, { error: "Invoice " + invoiceNo + " already belongs to " + (rows[0].customer_name_snapshot || rows[0].customer_code) + " (" + rows[0].customer_code + ")." });
              return null;
            }
            return rpc("gm_accounts_create_delivery_invoice", {
              p_customer_code: customerCode,
              p_customer_name: String(customer.name || customer.shopName || "Customer").slice(0, 120),
              p_invoice_no: invoiceNo,
              p_invoice_date: today,
              p_amount: amount,
              p_evidence_path: evidencePath,
              p_created_by: String(session.id).slice(0, 80),
            });
          }).then((invoiceId) => {
            if (invoiceId !== null) {
              logEvent(session, "Recorded delivery invoice #" + invoiceNo + " for " + (customer.name || customer.shopName || customerCode) + " (" + inr(amount) + ")");
              send(res, 201, { ok: true, invoiceId });
            }
          })
            .catch((e) => fail(res, e));
        } catch (e) { send(res, 400, { error: e.message }); }
      }, 8 * 1024);
      return true;
    }

    const evidenceMatch = /^\/api\/accounts\/evidence\/([0-9a-f-]{36})$/i.exec(p);
    if (req.method === "GET" && evidenceMatch) {
      if (!canBill(session) && !canCollect(session)) { send(res, 403, { error: "Accounts evidence permission required." }); return true; }
      const token = evidenceMatch[1].toLowerCase();
      (async () => {
        // One lookup for any file type (the stored path is "accounts/evidence/<id>.<jpg|png|webp>"), instead of trying each type in turn.
        const like = encodeURIComponent("accounts/evidence/" + token + ".*");
        const [allocations, invoices] = await Promise.all([
          rest("gm_accounts_collection_allocations?select=evidence_path,collection_id&evidence_path=like." + like),
          rest("gm_accounts_invoices?select=evidence_path,customer_code&evidence_path=like." + like),
        ]);
        const evidencePath = String((allocations[0] || invoices[0] || {}).evidence_path || "");
        const ext = (/\.(jpg|png|webp)$/i.exec(evidencePath) || [])[1];
        if (ext) {
          let allowed = false;
          if (allocations.length) {
            const ids = Array.from(new Set(allocations.map((x) => x.collection_id)));
            const collections = await rest("gm_accounts_collections?select=id,collected_by&id=in.(" + ids.join(",") + ")");
            allowed = collections.some((x) => canBill(session) || String(x.collected_by) === String(session.id));
          }
          if (invoices.length && (canBill(session) || invoices.some((x) => canAccessCustomer(session, x.customer_code)))) allowed = true;
          if (allowed) {
            const signed = files.signedUrl ? await files.signedUrl(evidencePath, 3600) : null;
            if (signed) {
              res.writeHead(302, { Location: signed, "Cache-Control": "private, max-age=3000" });
              return res.end();
            }
            const bytes = await files.get(evidencePath);
            if (!bytes) return send(res, 404, { error: "Evidence file is missing." });
            return sendEvidence(res, bytes, ext.toLowerCase());
          }
        }
        send(res, 404, { error: "Evidence not found." });
      })().catch((e) => { console.error("Accounts evidence read:", e.message); send(res, 502, { error: "Unable to load invoice evidence." }); });
      return true;
    }

    if (req.method === "GET" && p === "/api/accounts/collectible-customers") {
      if (!canCollect(session)) { send(res, 403, { error: "Sales collection permission required." }); return true; }
      rest("gm_accounts_invoices?select=customer_code,customer_name_snapshot&order=customer_name_snapshot.asc&limit=5000")
        .then((rows) => {
          const seen = new Set();
          const customers = rows.filter((x) => {
            if (seen.has(x.customer_code)) return false;
            seen.add(x.customer_code);
            return !!customerLookup(x.customer_code) && canAccessCustomer(session, x.customer_code);
          }).map((x) => ({ code: x.customer_code, name: x.customer_name_snapshot }));
          send(res, 200, { ok: true, customers });
        })
        .catch((e) => { console.error("Accounts customer list:", e.message); send(res, 502, { error: "Unable to load customers with Accounts records." }); });
      return true;
    }

    if (req.method === "GET" && p === "/api/accounts/reports/collections") {
      if (!canBill(session)) { send(res, 403, { error: "Billing permission required." }); return true; }
      const validDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v + "T00:00:00Z")) && new Date(v + "T00:00:00Z").toISOString().slice(0, 10) === v;
      const from = url.searchParams.get("from") || "", to = url.searchParams.get("to") || "";
      if (!validDate(from) || !validDate(to) || from > to) { send(res, 400, { error: "Enter a valid date range." }); return true; }
      const start = new Date(from + "T00:00:00+05:30").toISOString(), end = new Date(new Date(to + "T00:00:00+05:30").getTime() + 24 * 3600e3).toISOString();
      restAll("gm_accounts_collections?select=id,customer_code,customer_name_snapshot,collected_by,collector_name_snapshot,method,total_amount,status,received_at,approved_at&status=eq.approved&approved_at=gte." + encodeURIComponent(start) + "&approved_at=lt." + encodeURIComponent(end) + "&order=approved_at,id")
        .then((collections) => send(res, 200, { ok: true, from, to, generatedAt: new Date().toISOString(), ...buildCollectionReport({ collections }) }))
        .catch((e) => { console.error("Accounts collection report:", e.message); send(res, 502, { error: "Unable to load the collection report." }); });
      return true;
    }

    if (req.method === "GET" && p === "/api/accounts/reports/handovers") {
      if (!canBill(session)) { send(res, 403, { error: "Billing permission required." }); return true; }
      const validDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v + "T00:00:00Z")) && new Date(v + "T00:00:00Z").toISOString().slice(0, 10) === v;
      const from = url.searchParams.get("from") || "", to = url.searchParams.get("to") || "";
      if (!validDate(from) || !validDate(to) || from > to) { send(res, 400, { error: "Enter a valid date range." }); return true; }
      const start = new Date(from + "T00:00:00+05:30").toISOString(), end = new Date(new Date(to + "T00:00:00+05:30").getTime() + 24 * 3600e3).toISOString();
      restAll("gm_accounts_cash_movements?select=id,movement_type,from_employee_id,to_employee_id,amount,status,recorded_at,confirmed_by&movement_type=in.(handover,office_receipt)&recorded_at=gte." + encodeURIComponent(start) + "&recorded_at=lt." + encodeURIComponent(end) + "&order=recorded_at,id")
        .then((movements) => {
          const names = {};
          for (const e of (config.employeeList ? config.employeeList() : [])) if (e && e.id) names[String(e.id)] = String(e.name || e.id).slice(0, 120);
          send(res, 200, { ok: true, from, to, generatedAt: new Date().toISOString(), ...buildHandoverReport({ movements, names }) });
        })
        .catch((e) => { console.error("Accounts handover report:", e.message); send(res, 502, { error: "Unable to load the cash handover report." }); });
      return true;
    }

    if (req.method === "GET" && (p === "/api/accounts/reports/outstanding" || p === "/api/accounts/reports/ageing")) {
      if (!canBill(session)) { send(res, 403, { error: "Billing permission required." }); return true; }
      Promise.all([
        restAll("gm_accounts_invoices?select=id,customer_code,customer_name_snapshot,invoice_no,invoice_date,initial_outstanding&order=id"),
        restAll("gm_accounts_collection_allocations?select=invoice_id,amount,collection_id&order=id"),
        restAll("gm_accounts_collections?select=id,customer_code,approved_at,received_at&status=eq.approved&order=id"),
      ]).then(([invoices, allocations, approved]) => {
        const out = (p.endsWith("/ageing") ? buildAgeingReport : buildOutstandingReport)({ invoices, allocations, approvedCollectionIds: approved.map((x) => x.id) });
        if (!p.endsWith("/ageing") && Array.isArray(out.rows)) {
          const paidByInv = {};
          const approvedIds = new Set(approved.map((x) => x.id));
          for (const a of allocations) if (approvedIds.has(a.collection_id)) paidByInv[a.invoice_id] = (paidByInv[a.invoice_id] || 0) + Number(a.amount || 0);
          const openNosByCust = {}, lastPaidByCust = {};
          for (const inv of invoices) {
            const due = Number(inv.initial_outstanding || 0) - (paidByInv[inv.id] || 0);
            if (due > 0.004 && inv.invoice_no) (openNosByCust[inv.customer_code] = openNosByCust[inv.customer_code] || []).push("#" + inv.invoice_no);
          }
          for (const col of approved) {
            const d = String(col.approved_at || col.received_at || "").slice(0, 10);
            if (d && (!lastPaidByCust[col.customer_code] || d > lastPaidByCust[col.customer_code])) lastPaidByCust[col.customer_code] = d;
          }
          out.rows = out.rows.map((r) => ({ ...r, invoiceNos: openNosByCust[r.code] || [], lastPaidDate: lastPaidByCust[r.code] || "" }));
        }
        send(res, 200, { ok: true, generatedAt: new Date().toISOString(), ...out });
      }).catch((e) => { console.error("Accounts outstanding report:", e.message); send(res, 502, { error: "Unable to load the outstanding report." }); });
      return true;
    }

    if (req.method === "GET" && p === "/api/accounts/invoices/search") {
      if (!canBill(session)) { send(res, 403, { error: "Billing permission required." }); return true; }
      const q = String(url.searchParams.get("q") || "").replace(/[^A-Za-z0-9./_-]/g, "").trim().slice(0, 40);
      if (!q) { send(res, 200, { ok: true, invoices: [] }); return true; }
      rest("gm_accounts_invoices?select=id,customer_code,customer_name_snapshot,invoice_no,invoice_date,original_amount&invoice_no=ilike." + encodeURIComponent("*" + q + "*") + "&order=invoice_date.desc&limit=8")
        .then((rows) => send(res, 200, { ok: true, invoices: rows }))
        .catch((e) => { console.error("Accounts invoice search:", e.message); send(res, 502, { error: "Unable to search invoices." }); });
      return true;
    }

    if (req.method === "GET" && p === "/api/accounts/ledger-overview") {
      if (!canBill(session)) { send(res, 403, { error: "Billing permission required." }); return true; }
      Promise.all([
        restAll("gm_accounts_invoices?select=id,customer_code,customer_name_snapshot,invoice_no,invoice_date,original_amount,initial_outstanding&order=invoice_date.desc,id.desc"),
        restAll("gm_accounts_collection_allocations?select=invoice_id,amount,collection_id&order=id"),
        restAll("gm_accounts_collections?select=id&status=eq.approved&order=id"),
      ]).then(([invoices, allocations, approved]) => {
        const approvedSet = new Set(approved.map((x) => x.id));
        const paidByInv = {};
        for (const a of allocations) {
          if (approvedSet.has(a.collection_id)) {
            paidByInv[a.invoice_id] = (paidByInv[a.invoice_id] || 0) + Number(a.amount || 0);
          }
        }
        let totalOutstanding = 0, totalCollected = 0, closedCount = 0, openCount = 0;
        const list = invoices.map((inv) => {
          const initDue = inv.initial_outstanding != null ? Number(inv.initial_outstanding) : Number(inv.original_amount || 0);
          const paid = Number((paidByInv[inv.id] || 0).toFixed(2));
          const due = Number(Math.max(0, initDue - paid).toFixed(2));
          totalCollected += paid;
          totalOutstanding += due;
          if (due > 0.004) openCount++;
          else closedCount++;
          return {
            id: inv.id,
            customer_code: inv.customer_code,
            customer_name_snapshot: inv.customer_name_snapshot,
            invoice_no: String(inv.invoice_no || ""),
            outstanding: due,
          };
        });
        send(res, 200, {
          ok: true,
          stats: {
            totalInvoices: list.length,
            totalCollected: Number(totalCollected.toFixed(2)),
            totalOutstanding: Number(totalOutstanding.toFixed(2)),
            closedInvoices: closedCount,
            openInvoices: openCount,
          },
          invoices: list,
        });
      }).catch((e) => {
        console.error("Accounts ledger overview:", e.message);
        send(res, 502, { error: "Unable to load ledger overview." });
      });
      return true;
    }

    const statementMatch = /^\/api\/accounts\/customers\/([^/]+)\/statement$/.exec(p);
    if (req.method === "GET" && statementMatch) {
      if (!canBill(session)) { send(res, 403, { error: "Billing permission required." }); return true; }
      let customerCode;
      try { customerCode = decodeURIComponent(statementMatch[1]); } catch (_) { send(res, 400, { error: "Invalid customer code." }); return true; }
      const customer = customerCode && customerCode.length <= 80 ? customerLookup(customerCode) : null;
      if (!customer || !canAccessCustomer(session, customerCode)) { send(res, 404, { error: "Customer not found." }); return true; }
      const validDate = (v) => !v || (/^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v + "T00:00:00Z")) && new Date(v + "T00:00:00Z").toISOString().slice(0, 10) === v);
      const from = url.searchParams.get("from") || "", to = url.searchParams.get("to") || "";
      if (!validDate(from) || !validDate(to) || (from && to && from > to)) { send(res, 400, { error: "Enter a valid date range." }); return true; }
      (async () => {
        const invoices = await restAll("gm_accounts_invoices?select=id,invoice_no,invoice_date,source_kind,original_amount,initial_outstanding,created_at&customer_code=eq." + encodeURIComponent(customerCode) + "&order=id");
        let allocations = [];
        for (let i = 0; i < invoices.length; i += 40)
          allocations = allocations.concat(await restAll("gm_accounts_collection_allocations?select=id,invoice_id,amount,collection_id&invoice_id=in.(" + invoices.slice(i, i + 40).map((x) => x.id).join(",") + ")&order=id"));
        const colIds = Array.from(new Set(allocations.map((x) => x.collection_id)));
        let collections = [];
        for (let i = 0; i < colIds.length; i += 40)
          collections = collections.concat(await rest("gm_accounts_collections?select=id,status,method,received_at,approved_at,paid_on&status=eq.approved&id=in.(" + colIds.slice(i, i + 40).join(",") + ")"));
        const statement = buildStatement({ invoices, allocations, collections, from, to });
        send(res, 200, { ok: true, customer: { code: customerCode, name: String(customer.name || customer.shopName || customerCode), phone: String(customer.phone || "").slice(0, 40), address: String(customer.address || "").slice(0, 300) }, from, to, generatedAt: new Date().toISOString(), ...statement });
      })().catch((e) => { console.error("Accounts statement:", e.message); send(res, 502, { error: "Unable to load customer statement." }); });
      return true;
    }

    if (req.method === "GET" && invoiceMatch) {
      if (!canBill(session) && !canCollect(session)) { send(res, 403, { error: "Customer Accounts permission required." }); return true; }
      let customerCode;
      try { customerCode = decodeURIComponent(invoiceMatch[1]); } catch (_) { send(res, 400, { error: "Invalid customer code." }); return true; }
      if (!customerCode || customerCode.length > 80 || !customerLookup(customerCode) || !canAccessCustomer(session, customerCode)) { send(res, 404, { error: "Customer not found." }); return true; }
      rest("gm_accounts_invoices?select=id,customer_code,customer_name_snapshot,invoice_no,invoice_date,source_kind,original_amount,initial_outstanding,evidence_path,created_at,gm_accounts_invoice_edits(*),gm_accounts_invoice_adjustments(id,kind,amount,reason,created_by,created_at,reversed_at),gm_accounts_collection_allocations(invoice_id,amount,collection_id,gm_accounts_collections(status,method,received_at,paid_on,collector_name_snapshot))&customer_code=eq." + encodeURIComponent(customerCode) + "&order=invoice_date.desc,created_at.desc")
        .then(async (rows) => {
          // One database call: invoices with their payment allocations, edits, and adjustments.
          const approved = {}, pending = {};
          const paymentsBy = {};
          const nameOf = (id) => { if (!id) return ""; const n = config.employeeName(String(id)); return n && n !== "Employee" ? n : String(id); };
          const invoices = rows.map((r) => {
            const { gm_accounts_collection_allocations: al, gm_accounts_invoice_adjustments: adj, gm_accounts_invoice_edits: eds, ...inv } = r;
            inv.edits = (eds || [])
              .sort((x, y) => String(x.edited_at || x.created_at || "").localeCompare(String(y.edited_at || y.created_at || "")))
              .map((x) => Object.assign({}, x, {
                by: nameOf(x.edited_by || x.created_by || ""),
                at: x.edited_at || x.created_at || null,
                reason: String(x.reason || "").slice(0, 200),
              }));
            const live = (adj || []).filter((x) => !x.reversed_at).sort((x, y) => String(x.created_at).localeCompare(String(y.created_at)));
            inv.adjustments = live.map((x) => ({ id: x.id, kind: x.kind, amount: Number(x.amount), reason: String(x.reason || "").slice(0, 200), by: nameOf(x.created_by), at: x.created_at }));
            inv.discountAmount = Number(live.filter((x) => x.kind === "discount").reduce((t, x) => t + Number(x.amount || 0), 0).toFixed(2));
            inv.returnAmount = Number(live.filter((x) => x.kind === "return").reduce((t, x) => t + Number(x.amount || 0), 0).toFixed(2));
            for (const a of al || []) {
              const st = a.gm_accounts_collections && a.gm_accounts_collections.status;
              if (st === "approved") approved[inv.id] = (approved[inv.id] || 0) + Number(a.amount || 0);
              else if (st === "pending_approval") pending[inv.id] = (pending[inv.id] || 0) + Number(a.amount || 0);
              if (st === "approved" || st === "pending_approval") {
                const c = a.gm_accounts_collections || {};
                (paymentsBy[inv.id] = paymentsBy[inv.id] || []).push({ amount: Number(Number(a.amount || 0).toFixed(2)), at: c.received_at || null, paidOn: c.paid_on || null, by: String(c.collector_name_snapshot || "").slice(0, 80), method: c.method || "", status: st });
              }
            }
            return inv;
          });
          // Returns the delivery person recorded that the Super Admin has not approved yet (the bill is not reduced for them).
          const pendingReturnFor = (inv) => {
            const list = db("gm_inventory_returns_v1"), key = String(inv.invoice_no || "").trim().toLowerCase();
            let n = 0;
            (Array.isArray(list) ? list : []).forEach((r) => {
              if (r && r.status === "pending_inspection" && key && String(r.invoiceNo || "").trim().toLowerCase() === key && String(r.customerCode || "") === String(customerCode))
                n += Number(r.suggestedCredit) || 0;
            });
            return Math.round(n * 100) / 100;
          };
          const result = invoices.map((inv) => ({ ...inv, pendingReturn: pendingReturnFor(inv), payments: (paymentsBy[inv.id] || []).sort((x, y) => String(x.at).localeCompare(String(y.at))), approvedPaid: Number((approved[inv.id] || 0).toFixed(2)), pendingAmount: Number((pending[inv.id] || 0).toFixed(2)), outstanding: Number((Number(inv.initial_outstanding) - (approved[inv.id] || 0)).toFixed(2)), availableToCollect: Number((Number(inv.initial_outstanding) - (approved[inv.id] || 0) - (pending[inv.id] || 0)).toFixed(2)) }));
          send(res, 200, { ok: true, customerCode, invoices: result, canEdit: !!canEditInvoice(session) });
        }).catch((e) => { console.error("Accounts invoice read:", e.message); send(res, 502, { error: "Unable to load customer ledger." }); });
      return true;
    }

    if (req.method === "GET" && p === "/api/accounts/summary") {
      if (!canBill(session)) { send(res, 403, { error: "Billing permission required." }); return true; }
      const IST = 5.5 * 3600e3, DAY = 24 * 3600e3;
      const istDate = (t) => new Date(t + IST).toISOString().slice(0, 10);
      const today = istDate(Date.now());
      const todayStart = new Date(today + "T00:00:00+05:30").getTime();
      const chartFromMs = todayStart - 13 * DAY;
      // Range for "Collections" totals: today (default), this week (Monday on), this month, this year - all in India time.
      const RANGES = ["today", "week", "month", "year"];
      const range = RANGES.includes(url.searchParams.get("range")) ? url.searchParams.get("range") : "today";
      const dow = (new Date(todayStart + IST).getUTCDay() + 6) % 7; // Monday = 0
      const rangeStartMs = range === "week" ? todayStart - dow * DAY
        : range === "month" ? new Date(today.slice(0, 7) + "-01T00:00:00+05:30").getTime()
        : range === "year" ? new Date(today.slice(0, 4) + "-01-01T00:00:00+05:30").getTime() : todayStart;
      const chartFrom = new Date(Math.min(chartFromMs, rangeStartMs)).toISOString();
      const cachedSummary = summaryCache.get(range);
      if (cachedSummary && cachedSummary.exp > Date.now()) { send(res, 200, cachedSummary.body); return true; }
      Promise.all([
        ledgerTotals(["CUSTOMER_RECEIVABLE","EMPLOYEE_CASH_CUSTODY","OFFICE_CASH","UPI_CLEARING","BANK"]),
        restAll("gm_accounts_collections?select=method,total_amount,status,received_at&received_at=gte." + encodeURIComponent(chartFrom) + "&status=in.(approved,pending_approval)&order=received_at"),
        restAll("gm_accounts_collections?select=id,total_amount&status=eq.pending_approval&order=id"),
        restAll("gm_accounts_cash_movements?select=id&movement_type=in.(handover,office_receipt)&status=eq.recorded&order=id"),
        restAll("gm_accounts_upi_settlements?select=id&status=eq.pending&order=id"),
        restAll("gm_accounts_daily_closings?select=id&status=eq.pending_approval&order=id"),
        rest("gm_accounts_collections?select=id,customer_name_snapshot,collector_name_snapshot,method,total_amount,status,received_at,gm_accounts_collection_allocations(gm_accounts_invoices(invoice_no))&order=received_at.desc&limit=8")
          .catch(() => rest("gm_accounts_collections?select=id,customer_name_snapshot,collector_name_snapshot,method,total_amount,status,received_at&order=received_at.desc&limit=8")),
        restAll("gm_accounts_cash_movements?select=id&status=eq.disputed&order=id"),
        restAll("gm_accounts_upi_settlements?select=id&status=eq.disputed&order=id"),
        restAll("gm_accounts_daily_closings?select=id&status=eq.disputed&order=id"),
      ]).then(async ([lines, recentWindow, pendingCollections, pendingMoves, pendingUpi, pendingClosings, recent, badMoves, badUpi, badClosings]) => {
        // Invoice numbers for the recent rows (already joined in the one request above when the database allows it)
        if (recent.length && recent.every((r) => Array.isArray(r.gm_accounts_collection_allocations))) {
          for (const r of recent) {
            r.invoiceNos = Array.from(new Set(r.gm_accounts_collection_allocations.map((a) => { const v = Array.isArray(a.gm_accounts_invoices) ? a.gm_accounts_invoices[0] : a.gm_accounts_invoices; return v && v.invoice_no; }).filter(Boolean)));
            delete r.gm_accounts_collection_allocations;
          }
        } else {
          const recentIds = recent.map((x) => x.id);
          const recentAlloc = recentIds.length ? await rest("gm_accounts_collection_allocations?select=collection_id,invoice_id&collection_id=in.(" + recentIds.join(",") + ")") : [];
          const recentInvIds = Array.from(new Set(recentAlloc.map((x) => x.invoice_id)));
          const recentInv = recentInvIds.length ? await rest("gm_accounts_invoices?select=id,invoice_no&id=in.(" + recentInvIds.join(",") + ")") : [];
          const invNo = Object.fromEntries(recentInv.map((x) => [x.id, x.invoice_no]));
          for (const r of recent) r.invoiceNos = Array.from(new Set(recentAlloc.filter((a) => a.collection_id === r.id).map((a) => invNo[a.invoice_id]).filter(Boolean)));
        }
        const sums = { CUSTOMER_RECEIVABLE: 0, EMPLOYEE_CASH_CUSTODY: 0, OFFICE_CASH: 0, UPI_CLEARING: 0, BANK: 0 };
        for (const line of lines) sums[line.account_code] += Number(line.debit || 0) - Number(line.credit || 0);
        const money = (n) => Number(Number(n || 0).toFixed(2));
        const dayTotals = {};
        for (let i = 13; i >= 0; i--) dayTotals[istDate(todayStart - i * DAY + 1000)] = { date: istDate(todayStart - i * DAY + 1000), approved: 0, pending: 0 };
        const todayBy = { cash: 0, upi: 0, bank_transfer: 0, count: 0 };
        const rangeBy = { cash: 0, upi: 0, bank_transfer: 0, count: 0 };
        for (const row of recentWindow) {
          const day = istDate(new Date(row.received_at).getTime());
          const amount = Number(row.total_amount || 0);
          if (dayTotals[day]) dayTotals[day][row.status === "approved" ? "approved" : "pending"] += amount;
          if (new Date(row.received_at).getTime() >= rangeStartMs && rangeBy[row.method] !== undefined) { rangeBy[row.method] += amount; rangeBy.count += 1; }
          if (day === today && todayBy[row.method] !== undefined) { todayBy[row.method] += amount; todayBy.count += 1; }
        }
        const summaryBody = {
          ok: true,
          today,
          balances: {
            receivables: money(sums.CUSTOMER_RECEIVABLE), officeCash: money(sums.OFFICE_CASH), employeeCash: money(sums.EMPLOYEE_CASH_CUSTODY),
            upiClearing: money(sums.UPI_CLEARING), bank: money(sums.BANK),
          },
          todayCollections: { cash: money(todayBy.cash), upi: money(todayBy.upi), bankTransfer: money(todayBy.bank_transfer), total: money(todayBy.cash + todayBy.upi + todayBy.bank_transfer), count: todayBy.count },
          range, rangeFrom: istDate(rangeStartMs + 1000),
          rangeCollections: { cash: money(rangeBy.cash), upi: money(rangeBy.upi), bankTransfer: money(rangeBy.bank_transfer), total: money(rangeBy.cash + rangeBy.upi + rangeBy.bank_transfer), count: rangeBy.count },
          pending: {
            discrepancies: badMoves.length + badUpi.length + badClosings.length,
            collections: pendingCollections.length,
            collectionsAmount: money(pendingCollections.reduce((n, x) => n + Number(x.total_amount || 0), 0)),
            cashMovements: pendingMoves.length,
            upiSettlements: pendingUpi.length,
            dailyClosings: pendingClosings.length,
          },
          recent,
          daily: Object.values(dayTotals).map((d) => ({ date: d.date, approved: money(d.approved), pending: money(d.pending) })),
        };
        summaryCache.set(range, { exp: Date.now() + SUMMARY_CACHE_MS, body: summaryBody });
        send(res, 200, summaryBody);
      }).catch((e) => { console.error("Accounts summary read:", e.message); send(res, 502, { error: "Unable to load the Accounts dashboard." }); });
      return true;
    }

    if (req.method === "GET" && p === "/api/accounts/my-collections") {
      if (!canCollect(session)) { send(res, 403, { error: "Sales or Delivery collection permission required." }); return true; }
      rest("gm_accounts_collections?select=id,customer_name_snapshot,method,total_amount,status,received_at,rejection_reason,correction_note&collected_by=eq." + encodeURIComponent(String(session.id)) + "&order=received_at.desc&limit=30")
        .then((rows) => send(res, 200, { ok: true, collections: rows.map((x) => ({ ...x, total_amount: Number(x.total_amount || 0) })) }))
        .catch((e) => { console.error("Accounts my collections:", e.message); send(res, 502, { error: "Unable to load your collections." }); });
      return true;
    }

    // People who have collected money or uploaded pay-later bills: feeds the employee filter on Collections.
    if (req.method === "GET" && p === "/api/accounts/collectors") {
      if (!canBill(session)) { send(res, 403, { error: "Billing permission required." }); return true; }
      Promise.all([
        restAll("gm_accounts_collections?select=collected_by,collector_name_snapshot&order=collected_by"),
        restAll("gm_accounts_invoices?select=created_by&source_kind=eq.manual&order=created_by"),
      ]).then(([cols, invs]) => {
        const map = {};
        const labelFor = (id, snap) => {
          const n = config.employeeName(String(id));
          if (n && n !== "Employee") return n;
          return String(snap || id || "").trim();
        };
        for (const r of cols) if (r.collected_by) map[String(r.collected_by)] = labelFor(r.collected_by, r.collector_name_snapshot);
        for (const r of invs) if (r.created_by && !map[String(r.created_by)]) map[String(r.created_by)] = labelFor(r.created_by, "");
        const list = Object.keys(map).map((id) => ({ id, name: map[id] || id })).sort((x, y) => x.name.localeCompare(y.name));
        send(res, 200, { ok: true, collectors: list });
      }).catch((e) => { console.error("Accounts collectors read:", e.message); send(res, 502, { error: "Unable to load employees." }); });
      return true;
    }

    if (req.method === "GET" && p === "/api/accounts/collections") {
      if (!canBill(session)) { send(res, 403, { error: "Billing permission required." }); return true; }
      const STATUSES = ["pending_approval", "approved", "rejected", "reversed", "correction_requested"], METHODS = ["cash", "upi", "bank_transfer"];
      const q = url.searchParams;
      const status = STATUSES.includes(q.get("status")) ? q.get("status") : "";
      const method = METHODS.includes(q.get("method")) ? q.get("method") : "";
      const collector = String(q.get("collector") || "").replace(/[^A-Za-z0-9 _.:-]/g, "").trim().slice(0, 80);
      const visit = /^[A-Za-z0-9:_-]{1,90}$/.test(q.get("visit") || "") ? q.get("visit") : "";
      const search = String(q.get("q") || "").replace(/[^A-Za-z0-9 .&'-]/g, " ").trim().slice(0, 60);
      const dateOk = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || "") && !isNaN(new Date(v + "T00:00:00+05:30"));
      const from = dateOk(q.get("from")) ? q.get("from") : "", to = dateOk(q.get("to")) ? q.get("to") : "";
      const page = Math.max(1, Math.min(10000, parseInt(q.get("page"), 10) || 1)), size = 25;

      // Pay later: bills a worker uploaded but took no payment for. They are invoices with a bill photo and no collection yet.
      if (q.get("method") === "credit") {
        const nameOfC = (id) => { if (!id) return ""; const n = config.employeeName(String(id)); return n && n !== "Employee" ? n : String(id); };
        let cf = "&source_kind=eq.manual&evidence_path=neq." + encodeURIComponent(NO_PHOTO) + "&gm_accounts_collection_allocations=is.null";
        if (search) cf += "&customer_name_snapshot=ilike." + encodeURIComponent("*" + search + "*");
        if (from) cf += "&created_at=gte." + encodeURIComponent(new Date(from + "T00:00:00+05:30").toISOString());
        if (to) cf += "&created_at=lt." + encodeURIComponent(new Date(new Date(to + "T00:00:00+05:30").getTime() + 24 * 3600e3).toISOString());
        if (collector) cf += "&created_by=eq." + encodeURIComponent(collector);
        if (status) { send(res, 200, { ok: true, page, pageSize: size, total: 0, stats: null, rows: [] }); return true; }
        restPage("gm_accounts_invoices?select=id,customer_code,customer_name_snapshot,invoice_no,invoice_date,original_amount,evidence_path,created_by,created_at,gm_accounts_collection_allocations!left(id)" + cf + "&order=created_at.desc,id", (page - 1) * size, size).then((list) => {
          send(res, 200, {
            ok: true, page, pageSize: size, total: list.total, stats: null,
            rows: list.rows.map((x) => ({
              id: x.id, customer_code: x.customer_code, customer_name_snapshot: x.customer_name_snapshot,
              collected_by: x.created_by, collector_name_snapshot: nameOfC(x.created_by), method: "credit",
              total_amount: Number(x.original_amount || 0), note: "", status: "credit", received_at: x.created_at, visit_ref: null,
              invoices: [{ invoiceNo: x.invoice_no, invoiceDate: x.invoice_date, invoiceAmount: Number(x.original_amount || 0), amount: 0, outstanding: Number(x.original_amount || 0),
                evidenceUrl: "/api/accounts/evidence/" + (String(x.evidence_path).split("/").pop() || "").replace(/\.(jpg|png|webp)$/i, "") }],
            })),
          });
        }).catch((e) => { console.error("Accounts credit read:", e.message); send(res, 502, { error: "Unable to load pay-later bills." }); });
        return true;
      }
      let filter = "";
      if (status) filter += "&status=eq." + status;
      if (method) filter += "&method=eq." + method;
      if (visit) filter += "&visit_ref=eq." + encodeURIComponent(visit);
      if (collector) {
        const empLabel = config.employeeName(collector);
        if (empLabel && empLabel !== "Employee") {
          filter += "&or=(collected_by.eq." + encodeURIComponent(collector) + ",collector_name_snapshot.ilike." + encodeURIComponent("*" + empLabel + "*") + ")";
        } else {
          filter += "&or=(collected_by.eq." + encodeURIComponent(collector) + ",collector_name_snapshot.ilike." + encodeURIComponent("*" + collector + "*") + ")";
        }
      }
      // One customer's payments (the Payments tab on the Customers page)
      const custCode = String(q.get("code") || "").replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 40);
      if (custCode) filter += "&customer_code=eq." + encodeURIComponent(custCode);
      if (search) filter += "&customer_name_snapshot=ilike." + encodeURIComponent("*" + search + "*");
      if (from) filter += "&received_at=gte." + encodeURIComponent(new Date(from + "T00:00:00+05:30").toISOString());
      if (to) filter += "&received_at=lt." + encodeURIComponent(new Date(new Date(to + "T00:00:00+05:30").getTime() + 24 * 3600e3).toISOString());
      const IST = 5.5 * 3600e3, today = new Date(Date.now() + IST).toISOString().slice(0, 10);
      const monthStart = new Date(today.slice(0, 7) + "-01T00:00:00+05:30").toISOString();
      const cols = "id,customer_code,customer_name_snapshot,collected_by,collector_name_snapshot,method,total_amount,note,status,received_at,paid_on,approved_by,approved_at,rejection_reason,rejected_by,rejected_at,correction_note,correction_requested_by,correction_requested_at,visit_ref";
      const nameOf = (id) => { if (!id) return ""; const n = config.employeeName(String(id)); return n && n !== "Employee" ? n : String(id); };
      // The tile totals and the list are read at the same time (not one after the other), so the page loads faster.
      const noStats = url.searchParams.get("nostats") === "1";
      // The tile totals are added up by the database (one small call), not by downloading every collection row.
      const statsKey = "colstats:" + monthStart;
      const statsP = noStats ? Promise.resolve(null) : (async () => {
        const hit = summaryCache.get(statsKey);
        if (hit && hit.exp > Date.now()) return hit.body;
        const rows = await rpc("gm_accounts_collection_stats", { p_month_start: monthStart });
        const r = (Array.isArray(rows) ? rows[0] : rows) || {};
        const stats = {
          pendingCount: Number(r.pending_count || 0), pendingAmount: Number(Number(r.pending_amount || 0).toFixed(2)),
          approvedCount: Number(r.approved_count || 0), rejectedCount: Number(r.rejected_count || 0), correctionCount: Number(r.correction_count || 0),
          approvedMonthAmount: Number(Number(r.approved_month_amount || 0).toFixed(2)),
        };
        summaryCache.set(statsKey, { body: stats, exp: Date.now() + SUMMARY_CACHE_MS });
        return stats;
      })();
      statsP.catch(() => {});
      // "Old bills" filter: collections where every bill paid is dated BEFORE the day the money was collected.
      const kindOld = q.get("kind") === "old";
      let oldTotal = 0;
      const prepOld = kindOld ? (async () => {
        const cand = await rest("gm_accounts_collections?select=id,received_at&order=received_at.desc,id&limit=1500" + filter);
        const istDay = (iso) => new Date(Date.parse(iso) + IST).toISOString().slice(0, 10);
        const ids = cand.map((x) => x.id), allocByCol = {}, invIds = new Set();
        for (let i = 0; i < ids.length; i += 100) {
          const rows = await rest("gm_accounts_collection_allocations?select=collection_id,invoice_id&collection_id=in.(" + ids.slice(i, i + 100).join(",") + ")");
          for (const r of rows) { (allocByCol[r.collection_id] || (allocByCol[r.collection_id] = [])).push(r.invoice_id); invIds.add(r.invoice_id); }
        }
        const invDate = {}, invList = Array.from(invIds);
        for (let i = 0; i < invList.length; i += 100) {
          const rows = await rest("gm_accounts_invoices?select=id,invoice_date&id=in.(" + invList.slice(i, i + 100).join(",") + ")");
          for (const r of rows) invDate[r.id] = String(r.invoice_date || "").slice(0, 10);
        }
        const oldIds = cand.filter((c) => {
          const a = allocByCol[c.id] || [], day = istDay(c.received_at);
          return a.length > 0 && a.every((iid) => invDate[iid] && invDate[iid] < day);
        }).map((c) => c.id);
        oldTotal = oldIds.length;
        const pageIds = oldIds.slice((page - 1) * size, page * size);
        filter += pageIds.length ? "&id=in.(" + pageIds.join(",") + ")" : "&id=eq.00000000-0000-0000-0000-000000000000";
      })() : Promise.resolve();
      prepOld.then(() => restPage("gm_accounts_collections?select=" + cols + filter + "&order=received_at.desc,id", kindOld ? 0 : (page - 1) * size, size)).then(async (list) => {
        const ids = list.rows.map((x) => x.id);
        const allocations = ids.length ? await rest("gm_accounts_collection_allocations?select=collection_id,invoice_id,amount,evidence_path&collection_id=in.(" + ids.join(",") + ")") : [];
        const invoiceIds = Array.from(new Set(allocations.map((x) => x.invoice_id)));
        const [invoiceRows, paidRows] = invoiceIds.length ? await Promise.all([
          rest("gm_accounts_invoices?select=id,invoice_no,invoice_date,original_amount,initial_outstanding&id=in.(" + invoiceIds.join(",") + ")"),
          rpc("gm_accounts_invoice_paid", { p_invoice_ids: invoiceIds }),
        ]) : [[], []];
        const invoiceMap = Object.fromEntries(invoiceRows.map((x) => [x.id, x]));
        // Outstanding now = amount owed when the invoice was entered, minus every APPROVED payment against it (added up by the database).
        const approvedPaid = {};
        for (const row of paidRows || []) approvedPaid[row.invoice_id] = Number(row.paid || 0);
        const grouped = {};
        for (const row of allocations) {
          const inv = invoiceMap[row.invoice_id] || {};
          (grouped[row.collection_id] || (grouped[row.collection_id] = [])).push({
            invoiceNo: inv.invoice_no || "", invoiceDate: inv.invoice_date || "", invoiceAmount: Number(inv.original_amount || 0), amount: Number(row.amount || 0),
            outstanding: Number((Number(inv.initial_outstanding || 0) - (approvedPaid[row.invoice_id] || 0)).toFixed(2)),
            evidenceUrl: (row.evidence_path === NO_PHOTO ? null : "/api/accounts/evidence/" + (String(row.evidence_path).split("/").pop() || "").replace(/\.(jpg|png|webp)$/i, "")),
          });
        }
        const stats = await statsP;
        send(res, 200, {
          ok: true, page, pageSize: size, total: kindOld ? oldTotal : list.total,
          stats,
          rows: list.rows.map((x) => ({
            ...x, total_amount: Number(x.total_amount || 0), invoices: grouped[x.id] || [],
            // Show the person's name, not just their login id (A1).
            approved_by_name: nameOf(x.approved_by), rejected_by_name: nameOf(x.rejected_by), correction_requested_by_name: nameOf(x.correction_requested_by),
          })),
        });
      }).catch((e) => { console.error("Accounts collections read:", e.message); send(res, 502, { error: "Unable to load collections." }); });
      return true;
    }

    // The signed-in employee's own collections (their history screen).
    // How many of my collections the office asked me to correct (drives the red count and the Home banner).
    if (req.method === "GET" && p === "/api/accounts/collections/corrections") {
      // People who do not collect money (helpers, loaders...) simply have nothing to correct: an empty list, not an error.
      if (!canCollect(session)) { send(res, 200, { ok: true, count: 0, items: [] }); return true; }
      rest("gm_accounts_collections?select=id,customer_code,customer_name_snapshot,visit_ref,correction_note&status=eq.correction_requested&collected_by=eq." + encodeURIComponent(String(session.id)) + "&order=correction_requested_at.desc&limit=200")
        .then((list) => {
          const seen = {}, items = [];
          for (const x of list) { const k = x.visit_ref || x.id; if (seen[k]) continue; seen[k] = 1; items.push({ id: x.id, code: x.customer_code, customerName: x.customer_name_snapshot, note: x.correction_note || "" }); }
          send(res, 200, { ok: true, count: items.length, items: items.slice(0, 20) });
        })
        .catch((e) => { console.error("Accounts corrections count:", e.message); send(res, 502, { error: "Unable to load corrections." }); });
      return true;
    }

    if (req.method === "GET" && p === "/api/accounts/collections/mine") {
      if (!canCollect(session)) { send(res, 403, { error: "Collection permission required." }); return true; }
      const q = url.searchParams;
      const dateOk = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || "") && !isNaN(new Date(v + "T00:00:00+05:30"));
      let filter = "&collected_by=eq." + encodeURIComponent(String(session.id));
      if (dateOk(q.get("from"))) filter += "&received_at=gte." + encodeURIComponent(new Date(q.get("from") + "T00:00:00+05:30").toISOString());
      if (dateOk(q.get("to"))) filter += "&received_at=lt." + encodeURIComponent(new Date(new Date(q.get("to") + "T00:00:00+05:30").getTime() + 24 * 3600e3).toISOString());
      rest("gm_accounts_collections?select=id,customer_code,customer_name_snapshot,method,total_amount,status,received_at,visit_ref,note,correction_note" + filter + "&order=received_at.desc,id&limit=400").then(async (list) => {
        const ids = list.map((x) => x.id);
        const allocations = ids.length ? await rest("gm_accounts_collection_allocations?select=collection_id,invoice_id,amount,evidence_path&collection_id=in.(" + ids.join(",") + ")") : [];
        const invIds = Array.from(new Set(allocations.map((x) => x.invoice_id)));
        const invRows = invIds.length ? await rest("gm_accounts_invoices?select=id,invoice_no&id=in.(" + invIds.join(",") + ")") : [];
        const invMap = Object.fromEntries(invRows.map((x) => [x.id, x.invoice_no]));
        const grouped = {};
        for (const a of allocations)
          (grouped[a.collection_id] || (grouped[a.collection_id] = [])).push({
            invoiceNo: invMap[a.invoice_id] || "", amount: Number(a.amount || 0),
            evidenceUrl: (a.evidence_path === NO_PHOTO ? null : "/api/accounts/evidence/" + (String(a.evidence_path).split("/").pop() || "").replace(/\.(jpg|png|webp)$/i, "")),
          });
        send(res, 200, { ok: true, rows: list.map((x) => ({
          id: x.id, visitRef: x.visit_ref || "", customerCode: x.customer_code, customerName: x.customer_name_snapshot,
          method: x.method, total: Number(x.total_amount || 0), status: x.status, receivedAt: x.received_at, note: x.note || "", correctionNote: x.correction_note || "",
          invoices: grouped[x.id] || [],
        })) });
      }).catch((e) => { console.error("Accounts own collections:", e.message); send(res, 502, { error: "Unable to load your collections." }); });
      return true;
    }

    if (req.method === "GET" && p === "/api/accounts/collections/pending") {
      if (!canBill(session)) { send(res, 403, { error: "Billing permission required." }); return true; }
      rest("gm_accounts_collections?select=id,customer_code,customer_name_snapshot,collected_by,collector_name_snapshot,method,total_amount,note,status,received_at&status=eq.pending_approval&order=received_at.asc")
        .then(async (collections) => {
          const ids = collections.map((x) => x.id);
          const allocations = ids.length ? await rest("gm_accounts_collection_allocations?select=collection_id,invoice_id,amount,evidence_path&collection_id=in.(" + ids.join(",") + ")") : [];
          const invoiceIds = Array.from(new Set(allocations.map((x) => x.invoice_id)));
          const invoiceRows = invoiceIds.length ? await rest("gm_accounts_invoices?select=id,invoice_no,invoice_date&id=in.(" + invoiceIds.join(",") + ")") : [];
          const invoiceMap = Object.fromEntries(invoiceRows.map((x) => [x.id, x]));
          const grouped = {};
          for (const row of allocations) (grouped[row.collection_id] || (grouped[row.collection_id] = [])).push({ ...row, invoice: invoiceMap[row.invoice_id] || null, evidenceUrl: (row.evidence_path === NO_PHOTO ? null : "/api/accounts/evidence/" + (String(row.evidence_path).split("/").pop() || "").replace(/\.(jpg|png|webp)$/i, "")) });
          send(res, 200, { ok: true, collections: collections.map((x) => ({ ...x, allocations: grouped[x.id] || [] })) });
        })
        .catch((e) => { console.error("Accounts pending read:", e.message); send(res, 502, { error: "Unable to load pending collections." }); });
      return true;
    }

    if (req.method === "POST" && /^\/api\/accounts\/invoices\/[0-9a-f-]{36}\/edit$/i.test(p)) {
      if (!canEditInvoice(session)) { send(res, 403, { error: "Only Super Admin or Admin can edit invoices." }); return true; }
      const editId = p.split("/")[4];
      body(req, (err, input) => {
        if (err) return send(res, 400, { error: "Invalid request body." });
        const reason = String((input && input.reason) || "").trim();
        if (reason.length < 3 || reason.length > 200) return send(res, 400, { error: "Enter a reason for the change (3 to 200 characters)." });
        rest("gm_accounts_invoices?select=id,customer_code,evidence_path&id=eq." + encodeURIComponent(editId) + "&limit=1").then((found) => {
          if (!found.length) { send(res, 404, { error: "Invoice not found." }); return null; }
          const inv = found[0];
          const newPath = String((input && input.evidencePath) || "").trim();
          if (newPath && (!/^accounts\/evidence\/[0-9a-f-]{36}\.(jpg|png|webp)$/i.test(newPath) || !files || !files.has(newPath)))
            throw new Error("Upload and verify the new bill photo first.");
          const valid = validateOpeningInvoice({ customerCode: inv.customer_code, invoiceNo: input.invoiceNo, invoiceDate: input.invoiceDate,
            originalAmount: input.originalAmount, outstandingAmount: input.outstandingAmount, evidencePath: newPath || inv.evidence_path });
          const onPlan = planInvoiceOwner(valid.invoiceNo, valid.customerCode);
          if (onPlan) { send(res, 409, { error: "Invoice " + valid.invoiceNo + " is already on a Daily plan for " + onPlan.name + " (" + onPlan.code + ")." }); return null; }
          return rpc("gm_accounts_edit_invoice", {
            p_invoice_id: editId, p_invoice_no: valid.invoiceNo, p_invoice_date: valid.invoiceDate,
            p_original_amount: valid.originalAmount, p_outstanding_amount: valid.openingOutstanding,
            p_evidence_path: newPath, p_edited_by: String(session.id).slice(0, 80), p_reason: reason,
          }).then((out) => {
            logEvent(session, "Edited invoice #" + valid.invoiceNo + " (" + inv.customer_code + ") to " + inr(valid.originalAmount) + ", due " + inr(valid.openingOutstanding) + " — Reason: " + reason);
            send(res, 200, { ok: true, result: out });
          });
        }).catch((e) => { if (e && !e.status && /^(Upload|Enter|Choose|Original|Outstanding|A valid)/.test(e.message || "")) send(res, 400, { error: e.message }); else fail(res, e); });
      }, 16384);
      return true;
    }

    if (req.method === "POST" && /^\/api\/accounts\/invoices\/[0-9a-f-]{36}\/delete$/i.test(p)) {
      if (!canEditInvoice(session)) { send(res, 403, { error: "Only Super Admin or Admin can delete invoices." }); return true; }
      const delId = p.split("/")[4];
      body(req, (err, input) => {
        if (err) return send(res, 400, { error: "Invalid request body." });
        const reason = String((input && input.reason) || "").trim();
        if (reason.length < 3 || reason.length > 200) return send(res, 400, { error: "Enter a reason for the deletion (3 to 200 characters)." });
        rpc("gm_accounts_delete_invoice", { p_invoice_id: delId, p_deleted_by: String(session.id).slice(0, 80), p_reason: reason })
          .then((out) => {
            logEvent(session, "Deleted invoice " + delId + " — Reason: " + reason);
            send(res, 200, { ok: true, result: out });
          })
          .catch((e) => { const m = dbMessage(e); if (m) send(res, 400, { error: m }); else fail(res, e); });
      }, 4096);
      return true;
    }

    if (req.method === "POST" && /^\/api\/accounts\/invoices\/[0-9a-f-]{36}\/adjust$/i.test(p)) {
      if (!canEditInvoice(session)) { send(res, 403, { error: "Only Super Admin or Admin can add a discount or return credit." }); return true; }
      const adjId = p.split("/")[4];
      body(req, (err, input) => {
        if (err) return send(res, 400, { error: "Invalid request body." });
        const kind = String((input && input.kind) || "");
        const amount = Number(input && input.amount);
        const reason = String((input && input.reason) || "").trim();
        if (kind !== "discount" && kind !== "return") return send(res, 400, { error: "Choose discount or return credit." });
        if (!Number.isInteger(amount) || amount < 1 || amount > 100000000) return send(res, 400, { error: "Enter a whole-rupee amount, 1 or more." });
        if (reason.length < 3 || reason.length > 200) return send(res, 400, { error: "Enter a reason (3 to 200 characters)." });
        rpc("gm_accounts_adjust_invoice", { p_invoice_id: adjId, p_kind: kind, p_amount: amount, p_by: String(session.id).slice(0, 80), p_reason: reason })
          .then((out) => {
            logEvent(session, "Applied " + kind + " of " + inr(amount) + " on invoice " + adjId + " — Reason: " + reason);
            send(res, 200, { ok: true, result: out });
          })
          .catch((e) => { const m = dbMessage(e); if (m) send(res, 400, { error: m }); else fail(res, e); });
      }, 4096);
      return true;
    }

    if (req.method === "POST" && /^\/api\/accounts\/invoice-adjustments\/[0-9a-f-]{36}\/reverse$/i.test(p)) {
      if (!canEditInvoice(session)) { send(res, 403, { error: "Only Super Admin or Admin can reverse a discount or return credit." }); return true; }
      const revId = p.split("/")[4];
      body(req, (err, input) => {
        if (err) return send(res, 400, { error: "Invalid request body." });
        const reason = String((input && input.reason) || "").trim();
        if (reason.length < 3 || reason.length > 200) return send(res, 400, { error: "Enter a reason (3 to 200 characters)." });
        rpc("gm_accounts_reverse_invoice_adjustment", { p_adjustment_id: revId, p_by: String(session.id).slice(0, 80), p_reason: reason })
          .then((out) => {
            logEvent(session, "Reversed invoice adjustment " + revId + " — Reason: " + reason);
            send(res, 200, { ok: true, result: out });
          })
          .catch((e) => { const m = dbMessage(e); if (m) send(res, 400, { error: m }); else fail(res, e); });
      }, 4096);
      return true;
    }

    if (req.method === "POST" && p === "/api/accounts/opening-invoices") {
      if (!canBill(session)) { send(res, 403, { error: "Billing permission required." }); return true; }
      body(req, (err, input) => {
        if (err) return send(res, 400, { error: "Invalid request body." });
        try {
          const customer = customerLookup(input && input.customerCode);
          if (!customer) throw new Error("Customer not found.");
          const valid = validateOpeningInvoice(input);
          if (!/^accounts\/evidence\/[0-9a-f-]{36}\.(jpg|png|webp)$/i.test(valid.evidencePath) || !files || !files.has(valid.evidencePath))
            throw new Error("Upload and verify the opening invoice bill photo first.");
          const onPlan = planInvoiceOwner(valid.invoiceNo, valid.customerCode);
          if (onPlan) {
            send(res, 409, { error: "Invoice " + valid.invoiceNo + " is already on a Daily plan for " + onPlan.name + " (" + onPlan.code + "). One invoice number cannot be used for two customers." });
            return;
          }
          rest("gm_accounts_invoices?select=customer_code,customer_name_snapshot&invoice_no=eq." + encodeURIComponent(valid.invoiceNo) + "&customer_code=neq." + encodeURIComponent(valid.customerCode) + "&limit=1").then((other) => {
            if (other.length) {
              send(res, 409, { error: "Invoice " + valid.invoiceNo + " already belongs to " + (other[0].customer_name_snapshot || other[0].customer_code) + " (" + other[0].customer_code + "). One invoice number cannot be used for two customers." });
              return null;
            }
            return rpc("gm_accounts_create_opening_invoice", {
              p_customer_code: valid.customerCode,
              p_customer_name: String(customer.name || customer.shopName || "Customer").slice(0, 120),
              p_invoice_no: valid.invoiceNo,
              p_invoice_date: valid.invoiceDate,
              p_original_amount: valid.originalAmount,
              p_outstanding_amount: valid.openingOutstanding,
              p_evidence_path: valid.evidencePath,
              p_created_by: String(session.id).slice(0, 80),
            });
          }).then((invoiceId) => {
            if (invoiceId !== null) {
              logEvent(session, "Added opening invoice #" + valid.invoiceNo + " for " + (customer.name || customer.shopName || valid.customerCode) + " (" + inr(valid.originalAmount) + ", due " + inr(valid.openingOutstanding) + ")");
              send(res, 201, { ok: true, invoiceId });
            }
          })
            .catch((e) => fail(res, e));
        } catch (e) { send(res, 400, { error: e.message }); }
      }, 16384);
      return true;
    }

    if (req.method === "POST" && p === "/api/accounts/collections/split") {
      if (!canCollect(session)) { send(res, 403, { error: "Sales or Delivery collection permission required." }); return true; }
      body(req, (err, input) => {
        if (err) return send(res, 400, { error: "Invalid request body." });
        try {
          const customer = customerLookup(input && input.customerCode);
          if (!customer || !canAccessCustomer(session, input && input.customerCode)) throw new Error("Customer not found or not assigned to your account.");
          if (session.role === "worker" && !config.isActiveDeliveryWorker(session.id)) throw new Error("Active Delivery employee account required.");
          const requested = input && Array.isArray(input.allocations) ? input.allocations : [];
          const invoiceIds = Array.from(new Set(requested.map((x) => String((x && x.invoiceId) || "").trim()).filter(Boolean)));
          if (!invoiceIds.length || invoiceIds.length !== requested.length) throw new Error("Choose valid invoice allocations.");
          if (invoiceIds.some((id) => !/^[0-9a-f-]{36}$/i.test(id))) throw new Error("Choose valid invoice allocations.");
          rest("gm_accounts_invoices?select=id,customer_code,invoice_no,initial_outstanding&id=in.(" + invoiceIds.join(",") + ")&customer_code=eq." + encodeURIComponent(String(input.customerCode)))
            .then(async (invoiceRows) => {
              const allocRows = await rest("gm_accounts_collection_allocations?select=invoice_id,amount,collection_id&invoice_id=in.(" + invoiceIds.join(",") + ")");
              const collectionIds = Array.from(new Set(allocRows.map((x) => x.collection_id)));
              const approvedRows = collectionIds.length ? await rest("gm_accounts_collections?select=id,status&id=in.(" + collectionIds.join(",") + ")&status=eq.approved") : [];
              const approvedIds = new Set(approvedRows.map((x) => x.id));
              const paid = {}, balances = {};
              for (const row of allocRows) if (approvedIds.has(row.collection_id)) paid[row.invoice_id] = (paid[row.invoice_id] || 0) + Number(row.amount || 0);
              for (const inv of invoiceRows) balances[inv.id] = { customerCode: inv.customer_code, outstandingAmount: Number((Number(inv.initial_outstanding) - (paid[inv.id] || 0)).toFixed(2)) };
              const valid = validateSplitCollection(input, balances);
              for (const part of valid.parts) requireOldBillPhotos(session, valid.customerCode, invoiceRows, part.allocations);
              for (const part of valid.parts) for (const allocation of part.allocations) {
                if (allocation.evidencePath !== NO_PHOTO && (!/^accounts\/evidence\/[0-9a-f-]{36}\.(jpg|png|webp)$/i.test(allocation.evidencePath) || !files || !files.has(allocation.evidencePath)))
                  throw new Error("Upload and verify a bill photo for every invoice allocation.");
              }
              return rpc("gm_accounts_record_split_collection", {
                p_request_key: valid.requestKey,
                p_customer_code: valid.customerCode,
                p_customer_name: String(customer.name || customer.shopName || "Customer").slice(0, 120),
                p_collected_by: String(session.id).slice(0, 80),
                p_collector_name: String(session.name || config.employeeName(session.id) || "Employee").slice(0, 120),
                p_parts: valid.parts.map((x) => ({ method: x.method, allocations: x.allocations })),
                p_note: valid.note,
              }).then(async (result) => {
                await closeCorrection(session, input && input.correctsId);
                const photoOf = {}; // one photo update per invoice (a split can list the same invoice in more than one part)
                for (const part of valid.parts) for (const a of part.allocations) if (a.evidencePath && a.evidencePath !== NO_PHOTO) photoOf[a.invoiceId] = a.evidencePath;
                for (const id of Object.keys(photoOf)) await setInvoicePhotoSafe(id, photoOf[id], session.id);
                notifyCollection(session, customer, valid.parts.reduce((n, x) => n + Number(x.total || 0), 0), valid.parts.map((x) => ({ cash: "Cash", upi: "UPI", bank_transfer: "Bank" }[x.method] || x.method)).join(" + "));
                send(res, 201, { ...result, parts: valid.parts.map((x) => ({ method: x.method, total: x.total })) });
              });
            }).catch((e) => fail(res, e));
        } catch (e) { send(res, 400, { error: e.message }); }
      }, 65536);
      return true;
    }

    if (req.method === "POST" && p === "/api/accounts/collections") {
      if (!canCollect(session) && !isSuperAdmin(session)) { send(res, 403, { error: "Sales or Delivery collection permission required." }); return true; }
      body(req, (err, input) => {
        if (err) return send(res, 400, { error: "Invalid request body." });
        try {
          const customer = customerLookup(input && input.customerCode);
          if (!customer || !canAccessCustomer(session, input && input.customerCode)) throw new Error("Customer not found or not assigned to your account.");
          if (session.role === "worker" && !config.isActiveDeliveryWorker(session.id)) throw new Error("Active Delivery employee account required.");
          // "Paid on": the day the customer really paid (only a Super Admin with Billing permission may back-date).
          let paidOn = "";
          if (input && String(input.paidOn || "").trim()) {
            paidOn = String(input.paidOn).trim();
            const todayIst = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn) || isNaN(Date.parse(paidOn + "T00:00:00Z"))) throw new Error("Choose a valid Paid on date.");
            if (paidOn > todayIst) throw new Error("Paid on cannot be in the future.");
            if (paidOn === todayIst) paidOn = "";
            else if (!(isSuperAdmin(session) && canBill(session))) throw new Error("Only a Super Admin with Billing permission can back-date a payment.");
          }
          const requested = input && Array.isArray(input.allocations) ? input.allocations : [];
          const invoiceIds = Array.from(new Set(requested.map((x) => String((x && x.invoiceId) || "").trim()).filter(Boolean)));
          if (!invoiceIds.length || invoiceIds.length !== requested.length) throw new Error("Choose valid invoice allocations.");
          let valid;
          rest("gm_accounts_invoices?select=id,customer_code,invoice_no,initial_outstanding&id=in.(" + invoiceIds.join(",") + ")&customer_code=eq." + encodeURIComponent(String(input.customerCode)))
            .then(async (invoiceRows) => {
              const balances = {};
              const allocRows = await rest("gm_accounts_collection_allocations?select=invoice_id,amount,collection_id&invoice_id=in.(" + invoiceIds.join(",") + ")");
              const collectionIds = Array.from(new Set(allocRows.map((x) => x.collection_id)));
              const approvedRows = collectionIds.length ? await rest("gm_accounts_collections?select=id,status&id=in.(" + collectionIds.join(",") + ")&status=eq.approved") : [];
              const approvedIds = new Set(approvedRows.map((x) => x.id));
              const paid = {};
              for (const row of allocRows) if (approvedIds.has(row.collection_id)) paid[row.invoice_id] = (paid[row.invoice_id] || 0) + Number(row.amount || 0);
              for (const inv of invoiceRows) balances[inv.id] = { customerCode: inv.customer_code, outstandingAmount: Number((Number(inv.initial_outstanding) - (paid[inv.id] || 0)).toFixed(2)) };
              valid = validateCollection(input, balances);
              requireOldBillPhotos(session, valid.customerCode, invoiceRows, valid.allocations);
              for (const allocation of valid.allocations) {
                if (allocation.evidencePath !== NO_PHOTO && (!/^accounts\/evidence\/[0-9a-f-]{36}\.(jpg|png|webp)$/i.test(allocation.evidencePath) || !files || !files.has(allocation.evidencePath)))
                  throw new Error("Upload and verify a bill photo for every invoice allocation.");
              }
              const allocations = valid.allocations.map((a) => ({ invoiceId: a.invoiceId, amount: a.amount, evidencePath: a.evidencePath }));
              return rpc("gm_accounts_record_collection", {
                p_request_key: valid.requestKey,
                p_customer_code: valid.customerCode,
                p_customer_name: String(customer.name || customer.shopName || "Customer").slice(0, 120),
                p_collected_by: String(session.id).slice(0, 80),
                p_collector_name: String(session.name || config.employeeName(session.id) || "Employee").slice(0, 120),
                p_method: valid.method,
                p_allocations: allocations,
                p_note: valid.note,
              });
            }).then(async (result) => {
              await closeCorrection(session, input && input.correctsId);
              for (const a of valid.allocations) if (a.evidencePath && a.evidencePath !== NO_PHOTO) await setInvoicePhotoSafe(a.invoiceId, a.evidencePath, session.id);
              notifyCollection(session, customer, valid.allocations.reduce((n, a) => n + Number(a.amount || 0), 0), { cash: "Cash", upi: "UPI", bank_transfer: "Bank" }[valid.method] || valid.method);
              let autoApproved = false, approveError = "", paidOnError = "";
              if (paidOn) {
                const paidColId = result && (result.collection_id || result.collectionId || result.id);
                try {
                  await rpc("gm_accounts_set_collection_paid_on", { p_collection_id: paidColId, p_paid_on: paidOn, p_changed_by: String(session.id).slice(0, 80) });
                  logEvent(session, "Back-dated collection " + paidColId + " to " + paidOn);
                } catch (e) { paidOnError = String((e && e.message) || "Could not save the Paid on date").slice(0, 200); }
              }
              // If the date could not be saved, do NOT approve: the payment stays in Pending approval so the ledger never gets a wrong date.
              if (input && input.autoApprove && !paidOnError) {
                if (!(isSuperAdmin(session) && canBill(session))) approveError = "Only a Super Admin with Billing permission can approve a collection straight away.";
                else {
                  const colId = result && (result.collection_id || result.collectionId || result.id);
                  if (colId) {
                    // The collection is already saved; if approving fails it stays in Pending approval and the page is told why.
                    try {
                      await rpc("gm_accounts_approve_collection", { p_collection_id: colId, p_approved_by: String(session.id).slice(0, 80) });
                      autoApproved = true;
                      logEvent(session, "Approved collection " + colId + " (Super Admin direct entry)");
                    } catch (e) { approveError = String((e && e.message) || "Could not approve").slice(0, 200); }
                  }
                }
              }
              send(res, 201, Object.assign({}, result, { autoApproved, approveError, paidOnError }));
            })
            .catch((e) => fail(res, e));
        } catch (e) { send(res, 400, { error: e.message }); }
      }, 32768);
      return true;
    }

    if (req.method === "GET" && p === "/api/accounts/upi-settlements") {
      if (!canBill(session)) { send(res,403,{error:"Billing permission required."}); return true; }
      Promise.all([
        ledgerTotals(["UPI_CLEARING"]),
        rest("gm_accounts_upi_settlements?select=id,request_key,amount,bank_reference,bank_credit_date,note,status,recorded_by,recorded_at,confirmed_by,confirmed_at&order=recorded_at.desc&limit=200"),
        rest("gm_accounts_collections?select=id,customer_name_snapshot,collected_by,collector_name_snapshot,total_amount,received_at,status&method=eq.upi&status=eq.approved&order=received_at.desc&limit=100")
      ]).then(([lines,settlements,collections])=>{
        const balance=Number(lines.reduce((n,x)=>n+Number(x.debit||0)-Number(x.credit||0),0).toFixed(2));
        send(res,200,{ok:true,upiClearingBalance:balance,settlements,collections});
      }).catch(e=>{console.error("UPI settlement read:",e.message);send(res,502,{error:"Unable to load UPI settlement register."});});
      return true;
    }

    if (req.method === "POST" && p === "/api/accounts/upi-settlements") {
      if (!canBill(session)) { send(res,403,{error:"Billing permission required."}); return true; }
      body(req,(err,input)=>{
        if(err)return send(res,400,{error:"Invalid UPI settlement request."});
        try {
          const amount=Number(input&&input.amount), reference=String(input&&input.bankReference||"").trim();
          const date=String(input&&input.bankCreditDate||"").trim(), key=String(input&&input.requestKey||"").trim();
          if(!Number.isFinite(amount)||amount<=0||amount>10000000)throw new Error("Enter a valid settlement amount.");
          if(!/^[A-Za-z0-9][A-Za-z0-9 ./_-]{3,79}$/.test(reference))throw new Error("Enter a valid bank UTR/reference (4–80 characters).");
          if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||Number.isNaN(Date.parse(date+"T00:00:00Z")))throw new Error("Select the bank credit date.");
          if(!/^[A-Za-z0-9:_-]{12,100}$/.test(key))throw new Error("Invalid settlement request reference.");
          return rpc("gm_accounts_create_upi_settlement",{p_request_key:key,p_amount:amount,p_bank_reference:reference,p_bank_credit_date:date,p_note:String(input.note||"").slice(0,300),p_recorded_by:String(session.id)})
            .then(result=>send(res,201,result)).catch(e=>fail(res,e));
        }catch(e){send(res,400,{error:e.message});}
      },8192);
      return true;
    }

    const upiSettlementAction=/^\/api\/accounts\/upi-settlements\/([0-9a-f-]{36})\/(confirm|dispute)$/.exec(p);
    if(req.method==="POST"&&upiSettlementAction){
      if(!canBill(session)){send(res,403,{error:"Billing permission required."});return true;}
      if(upiSettlementAction[2]==="confirm"){
        rpc("gm_accounts_confirm_upi_settlement",{p_settlement_id:upiSettlementAction[1],p_confirmed_by:String(session.id)})
          .then(result=>send(res,200,result)).catch(e=>fail(res,e));
      }else{
        body(req,(err,input)=>{
          if(err)return send(res,400,{error:"Invalid dispute request."});
          const reason=String(input&&input.reason||"").trim();
          if(!reason||reason.length>300)return send(res,400,{error:"Enter a dispute reason (maximum 300 characters)."});
          rpc("gm_accounts_dispute_upi_settlement",{p_settlement_id:upiSettlementAction[1],p_disputed_by:String(session.id),p_reason:reason})
            .then(result=>send(res,200,result)).catch(e=>fail(res,e));
        },8192);
      }
      return true;
    }

    if (req.method === "GET" && p === "/api/accounts/daily-closing") {
      if (!canBill(session)) { send(res,403,{error:"Billing permission required."}); return true; }
      Promise.all([
        ledgerTotals(["EMPLOYEE_CASH_CUSTODY","OFFICE_CASH","UPI_CLEARING","BANK"]),
        rest("gm_accounts_daily_closings?select=id,closing_date,expected_employee_total,counted_employee_total,expected_office_cash,counted_office_cash,expected_upi_clearing,expected_bank,employee_variance,office_variance,total_cash_variance,status,variance_status,note,submitted_by,submitted_at,approved_by,approved_at,dispute_reason&order=closing_date.desc&limit=60")
      ]).then(([lines,history])=>{
        const balances=new Map(); const totals={OFFICE_CASH:0,UPI_CLEARING:0,BANK:0};
        for(const line of lines){const amount=Number(line.debit||0)-Number(line.credit||0);if(line.account_code==="EMPLOYEE_CASH_CUSTODY"&&line.employee_id)balances.set(line.employee_id,(balances.get(line.employee_id)||0)+amount);else if(Object.prototype.hasOwnProperty.call(totals,line.account_code))totals[line.account_code]+=amount;}
        const names=new Map((config.employeeList?config.employeeList():[]).map(x=>[String(x.id),String(x.name||"Employee")]));
        const employees=Array.from(balances.entries()).filter(([,balance])=>Math.abs(balance)>0.0001).map(([id,balance])=>({employeeId:id,name:names.get(id)||"Employee",expectedBalance:Number(balance.toFixed(2))})).sort((a,b)=>a.name.localeCompare(b.name));
        send(res,200,{ok:true,employees,officeCash:Number(totals.OFFICE_CASH.toFixed(2)),upiClearing:Number(totals.UPI_CLEARING.toFixed(2)),bankBalance:Number(totals.BANK.toFixed(2)),history});
      }).catch(e=>{console.error("Daily closing read:",e.message);send(res,502,{error:"Unable to load daily closing balances."});});
      return true;
    }

    if (req.method === "POST" && p === "/api/accounts/daily-closing") {
      if (!canBill(session)) { send(res,403,{error:"Billing permission required."}); return true; }
      body(req,(err,input)=>{
        if(err)return send(res,400,{error:"Invalid daily closing request."});
        try{
          const date=String(input&&input.closingDate||"");
          if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||Number.isNaN(Date.parse(date+"T00:00:00Z")))throw new Error("Choose a valid closing date.");
          const office=Number(input&&input.countedOfficeCash);
          if(!Number.isFinite(office)||office<0||office>10000000)throw new Error("Enter a valid physical office cash count.");
          const rows=input&&input.employeeCounts;
          if(!Array.isArray(rows)||rows.length>500)throw new Error("Invalid employee cash counts.");
          const seen=new Set();
          for(const row of rows){const id=String(row&&row.employeeId||"").trim(),amount=Number(row&&row.amount);if(!id||id.length>80||seen.has(id)||!Number.isFinite(amount)||amount<0||amount>10000000)throw new Error("Enter one valid count for each employee.");seen.add(id);}
          const key=String(input&&input.requestKey||"").trim();if(!/^[a-zA-Z0-9:_-]{12,100}$/.test(key))throw new Error("Invalid closing request reference.");
          rpc("gm_accounts_create_daily_closing",{p_request_key:key,p_closing_date:date,p_counted_employee_balances:rows,p_counted_office_cash:office,p_note:String(input.note||"").slice(0,300),p_submitted_by:String(session.id)})
            .then(result=>send(res,201,result)).catch(e=>fail(res,e));
        }catch(e){send(res,400,{error:e.message});}
      },32768);
      return true;
    }

    const dailyClosingAction=/^\/api\/accounts\/daily-closing\/([0-9a-f-]{36})\/(approve|dispute)$/.exec(p);
    if(req.method==="POST"&&dailyClosingAction){
      if(!canBill(session)){send(res,403,{error:"Billing permission required."});return true;}
      if(dailyClosingAction[2]==="approve"){
        rpc("gm_accounts_approve_daily_closing",{p_closing_id:dailyClosingAction[1],p_approved_by:String(session.id)})
          .then(result=>send(res,200,result)).catch(e=>fail(res,e));
      }else{
        body(req,(err,input)=>{if(err)return send(res,400,{error:"Invalid dispute request."});const reason=String(input&&input.reason||"").trim();if(!reason||reason.length>300)return send(res,400,{error:"Enter a dispute reason (maximum 300 characters)."});
          rpc("gm_accounts_dispute_daily_closing",{p_closing_id:dailyClosingAction[1],p_disputed_by:String(session.id),p_reason:reason}).then(result=>send(res,200,result)).catch(e=>fail(res,e));
        },8192);
      }
      return true;
    }

    // Cash Closing: the office counts cash at the desk and receives it from each employee in one step.
    if (req.method === "GET" && p === "/api/accounts/cash-closing") {
      if (!canBill(session)) { send(res, 403, { error: "Billing permission required." }); return true; }
      const todayIst = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
      const qDate = String(url.searchParams.get("date") || "");
      const viewDate = /^\d{4}-\d{2}-\d{2}$/.test(qDate) && qDate <= todayIst ? qDate : todayIst;
      const dayFrom = new Date(viewDate + "T00:00:00+05:30").toISOString();
      const dayTo = new Date(new Date(viewDate + "T00:00:00+05:30").getTime() + 86400000).toISOString();
      const startIso = new Date(todayIst + "T00:00:00+05:30").toISOString();
      const custodyLines = async () => {
        const none = { rows: [], scopes: new Map() };
        if (viewDate !== todayIst) return none;
        const fetchAll = async (select) => {
          let out = [], off = 0;
          for (let n = 0; n < 60; n++) {
            const page = await rest("gm_accounts_journal_lines?select=" + select + "&account_code=eq.EMPLOYEE_CASH_CUSTODY&order=created_at.asc,id.asc&limit=1000&offset=" + off);
            out = out.concat(page); if (page.length < 1000) break; off += 1000;
          }
          return out;
        };
        try {
          let rows;
          try { rows = await fetchAll("employee_id,debit,credit,created_at,gm_accounts_journal_entries(source_type,source_id)"); }
          catch (e) { rows = await fetchAll("employee_id,debit,credit,created_at"); }
          const scopes = new Map();
          try {
            const sm = await restAll("gm_accounts_cash_movements?select=id,reference&or=(reference.like.cash-closing:cc-e-*,reference.like.cash-closing:cc-t-*)&order=confirmed_at,id");
            for (const m of sm) scopes.set(m.id, String(m.reference).startsWith("cash-closing:cc-e-") ? "earlier" : "today");
          } catch (e) { console.error("Cash closing scope lookup skipped:", e.message); }
          return { rows, scopes };
        } catch (e) { console.error("Cash closing earlier-days lookup skipped:", e.message); return none; }
      };
      const dayCash = () => viewDate === todayIst ? Promise.resolve([]) :
        restAll("gm_accounts_collections?select=collected_by,collector_name_snapshot,total_amount&status=eq.approved&method=eq.cash&approved_at=gte." + encodeURIComponent(dayFrom) + "&approved_at=lt." + encodeURIComponent(dayTo) + "&order=approved_at,id").catch(e => { console.error("Cash closing day collections skipped:", e.message); return []; });
      Promise.all([
        dayCash(),
        custodyLines(),
        ledgerTotals(["EMPLOYEE_CASH_CUSTODY"]),
        rest("gm_accounts_cash_movements?select=id,movement_type,from_employee_id,amount,reference,note,recorded_by,confirmed_at&or=(reference.like.cash-closing:*,reference.like.cash-closing-diff:*)&confirmed_at=gte." + encodeURIComponent(dayFrom) + "&confirmed_at=lt." + encodeURIComponent(dayTo) + "&order=confirmed_at.desc&limit=300")
      ]).then(([cols, cl, lines, moves]) => {
        const istDay = (t) => new Date(t).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
        const queues = new Map(); // unclosed cash per employee, oldest first: [{date, amount}]
        for (const l of cl.rows) {
          const id = l.employee_id; if (!id) continue;
          const q = queues.get(id) || []; queues.set(id, q);
          const day = istDay(l.created_at), dr = Number(l.debit || 0); let cr = Number(l.credit || 0);
          if (dr > 0) q.push({ date: day, amount: dr });
          if (cr > 0) {
            let ent = l.gm_accounts_journal_entries; if (Array.isArray(ent)) ent = ent[0];
            const sc = ent && ent.source_type === "office_cash_receipt" ? cl.scopes.get(ent.source_id) : null;
            const take = (pred) => { for (let k = 0; k < q.length && cr > 0.0001;) { if (!pred(q[k])) { k++; continue; } const t = Math.min(cr, q[k].amount); q[k].amount -= t; cr -= t; if (q[k].amount <= 0.0001) q.splice(k, 1); else k++; } };
            if (sc === "earlier") take(x => x.date < day); else if (sc === "today") take(x => x.date === day);
            take(() => true);
          }
        }
        const carriedFor = (id, b) => {
          const by = new Map();
          for (const x of (queues.get(id) || [])) if (x.date < todayIst) by.set(x.date, (by.get(x.date) || 0) + x.amount);
          let dates = Array.from(by.entries()).map(([date, amount]) => ({ date, amount: Number(amount.toFixed(2)) })).filter(x => x.amount > 0.004);
          let carried = Number(Math.min(b, dates.reduce((n, x) => n + x.amount, 0)).toFixed(2));
          if (carried <= 0.004) { carried = 0; dates = []; }
          return { carried, dates };
        };
        const balances = new Map();
        for (const l of lines) if (l.employee_id) balances.set(l.employee_id, (balances.get(l.employee_id) || 0) + Number(l.debit || 0) - Number(l.credit || 0));
        const list = config.employeeList ? config.employeeList() : [];
        const names = new Map(list.map(x => [String(x.id), String(x.name || "Employee")]));
        const employees = Array.from(balances.entries()).filter(([, b]) => b > 0.0001).map(([id, b]) => ({ employeeId: id, name: names.get(id) || "Employee", expected: Number(b.toFixed(2)), carried: carriedFor(id, b).carried, carriedDates: carriedFor(id, b).dates })).sort((a, b) => a.name.localeCompare(b.name));
        const today = viewDate;
        const diffs = new Map();
        for (const m of moves) if ((m.movement_type === "shortage" || m.movement_type === "excess") && String(m.reference).startsWith("cash-closing-diff:")) diffs.set(String(m.reference).slice(18), { type: m.movement_type, amount: Number(m.amount), note: m.note });
        const received = moves.filter(m => m.movement_type === "office_receipt" && m.confirmed_at && new Date(m.confirmed_at).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }) === today)
          .map(m => ({ id: m.id, employeeId: m.from_employee_id, name: names.get(m.from_employee_id) || "Employee", counted: Number(m.amount), at: m.confirmed_at, difference: diffs.get(m.id) || null }));
        const byEmp = new Map();
        for (const c of cols) { const id = String(c.collected_by); const r = byEmp.get(id) || { employeeId: id, name: names.get(id) || c.collector_name_snapshot || "Employee", cash: 0, count: 0 }; r.cash += Number(c.total_amount || 0); r.count++; byEmp.set(id, r); }
        const recvIds = new Set(received.map(x => String(x.employeeId)));
        const liveIds = new Set(employees.map(x => x.employeeId));
        const collected = Array.from(byEmp.values()).map(r => ({ ...r, cash: Number(r.cash.toFixed(2)), status: recvIds.has(r.employeeId) ? "closed" : liveIds.has(r.employeeId) ? "pending" : "closed_later" })).sort((a, b) => a.name.localeCompare(b.name));
        const totalExpected = Number(employees.reduce((n, x) => n + x.expected, 0).toFixed(2));
        const totalReceived = Number(received.reduce((n, x) => n + x.counted, 0).toFixed(2));
        send(res, 200, { ok: true, date: today, isToday: today === todayIst, collected, todayDate: todayIst, employees, received, totalExpected, totalReceived });
      }).catch(e => { console.error("Cash closing read:", e.message); send(res, 502, { error: "Unable to load cash closing." }); });
      return true;
    }

    if (req.method === "POST" && p === "/api/accounts/cash-closing/receive") {
      if (!canBill(session)) { send(res, 403, { error: "Billing permission required." }); return true; }
      body(req, (err, input) => {
        if (err) return send(res, 400, { error: "Invalid cash receipt request." });
        try {
          const employeeId = String(input && input.employeeId || "").trim();
          const expected = Number(input && input.expected);
          const rows = input && input.denominations, allowed = [500, 200, 100, 50, 20, 10, 5, 2, 1];
          if (!employeeId || employeeId.length > 80) throw new Error("Choose an employee.");
          if (employeeId === String(session.id)) throw new Error("You cannot receive cash from yourself.");
          if (!Number.isFinite(expected) || expected <= 0) throw new Error("Enter a valid expected amount.");
          if (!Array.isArray(rows) || rows.length !== 9) throw new Error("Enter all nine denomination counts.");
          const seen = new Set(); let total = 0;
          for (const row of rows) {
            const d = Number(row && row.denomination), n = Number(row && row.pieceCount);
            if (!allowed.includes(d) || seen.has(d) || !Number.isSafeInteger(n) || n < 0 || n > 100000) throw new Error("Enter valid denomination counts.");
            seen.add(d); total += d * n;
          }
          if (total <= 0) throw new Error("Enter the cash you counted.");
          const reason = String(input.reason || "").trim().slice(0, 300);
          const action = String(input.differenceAction || "");
          const different = Number(total.toFixed(2)) !== Number(expected.toFixed(2)) && total !== Math.round(expected); // a count equal to the rounded-off amount is a match
          if (different && !reason) throw new Error("Enter a reason for the difference.");
          if (different && action !== "record" && action !== "employee") throw new Error("Choose how to handle the difference.");
          const key = String(input.requestKey || "").trim();
          if (!/^[a-zA-Z0-9:_-]{12,100}$/.test(key)) throw new Error("Invalid receipt reference.");
          const scope = String(input.scope || "");
          if (scope && scope !== "earlier" && scope !== "today") throw new Error("Invalid receipt scope.");
          if (scope && !key.startsWith(scope === "earlier" ? "cc-e-" : "cc-t-")) throw new Error("Invalid receipt reference.");
          return rpc(scope ? "gm_accounts_receive_cash_part" : "gm_accounts_receive_cash", { p_request_key: key, p_employee_id: employeeId, p_expected: expected, p_denominations: rows, p_reason: reason, p_difference_action: different ? action : "", p_received_by: String(session.id) })
            .then(result => send(res, 201, result)).catch(e => fail(res, e));
        } catch (e) { send(res, 400, { error: e.message }); }
      }, 16384);
      return true;
    }

    if (req.method === "GET" && p === "/api/accounts/office-cash") {
      if (!canBill(session)) { send(res, 403, { error: "Billing permission required." }); return true; }
      Promise.all([
        ledgerTotals(["OFFICE_CASH"]),
        rest("gm_accounts_cash_movements?select=id,movement_type,from_employee_id,to_employee_id,amount,status,reference,note,recorded_by,recorded_at,confirmed_by,confirmed_at&movement_type=eq.office_receipt&order=recorded_at.desc&limit=200")
      ]).then(([lines,movements])=>{
        const balance=Number(lines.reduce((n,x)=>n+Number(x.debit||0)-Number(x.credit||0),0).toFixed(2));
        const names={};for(const e of (config.employeeList?config.employeeList():[])) if(e&&e.id) names[String(e.id)]=String(e.name||e.id).slice(0,120);
        send(res,200,{ok:true,officeBalance:balance,movements,names});
      }).catch(e=>{console.error("Office cash read:",e.message);send(res,502,{error:"Unable to load office cash register."});});
      return true;
    }

    if (req.method === "POST" && p === "/api/accounts/office-deposits") {
      if (!canCollect(session)) { send(res,403,{error:"Cash deposit permission required."}); return true; }
      body(req,(err,input)=>{
        if(err)return send(res,400,{error:"Invalid office deposit request."});
        try {
          const amount=Number(input&&input.amount), rows=input&&input.denominations, allowed=[500,200,100,50,20,10];
          if(!Number.isFinite(amount)||amount<=0||amount>10000000)throw new Error("Enter a valid deposit amount.");
          if(!Array.isArray(rows)||rows.length!==6)throw new Error("Enter all six denomination counts.");
          const seen=new Set();let total=0;
          for(const row of rows){const d=Number(row&&row.denomination),n=Number(row&&row.pieceCount);if(!allowed.includes(d)||seen.has(d)||!Number.isSafeInteger(n)||n<0)throw new Error("Invalid denomination counts.");seen.add(d);total+=d*n;}
          if(seen.size!==6||Number(total.toFixed(2))!==Number(amount.toFixed(2)))throw new Error("Denomination total must equal the deposit amount.");
          const key=String(input.requestKey||"").trim();if(!/^[a-zA-Z0-9:_-]{12,100}$/.test(key))throw new Error("Invalid deposit reference.");
          return rpc("gm_accounts_create_office_deposit",{p_request_key:key,p_employee_id:String(session.id),p_amount:amount,p_denominations:rows,p_note:String(input.note||"").slice(0,300),p_recorded_by:String(session.id)})
            .then(result=>send(res,201,result)).catch(e=>fail(res,e));
        }catch(e){send(res,400,{error:e.message});}
      },16384);
      return true;
    }

    const officeDepositAction=/^\/api\/accounts\/office-deposits\/([0-9a-f-]{36})\/confirm$/.exec(p);
    if(req.method==="POST"&&officeDepositAction){
      if(!canBill(session)){send(res,403,{error:"Billing permission required."});return true;}
      rpc("gm_accounts_confirm_office_deposit",{p_movement_id:officeDepositAction[1],p_confirmed_by:String(session.id)})
        .then(result=>send(res,200,result)).catch(e=>fail(res,e));
      return true;
    }

    if (req.method === "GET" && p === "/api/accounts/cash-recipients") {
      if (!canCollect(session)) { send(res, 403, { error: "Cash handover permission required." }); return true; }
      const recipients = (config.employeeList ? config.employeeList() : []).filter(x => x && x.id && String(x.id) !== String(session.id) && x.active !== false).map(x => ({ id: String(x.id), name: String(x.name || "Employee").slice(0, 120) }));
      send(res, 200, { ok: true, employees: recipients });
      return true;
    }

    if (req.method === "GET" && p === "/api/accounts/cash-custody") {
      if (!canBill(session) && !canCollect(session)) { send(res, 403, { error: "Cash custody permission required." }); return true; }
      const ownOnly = !canBill(session);
      const employeeId = String(session.id);
      Promise.all([
        rest("gm_accounts_cash_movements?select=id,movement_type,method,from_employee_id,to_employee_id,amount,status,reference,note,recorded_by,recorded_at,confirmed_by,confirmed_at&or=(from_employee_id.eq." + encodeURIComponent(employeeId) + ",to_employee_id.eq." + encodeURIComponent(employeeId) + ")&order=recorded_at.desc&limit=100"),
        ledgerTotals(["EMPLOYEE_CASH_CUSTODY"], employeeId)
      ]).then(([movements, ownLines]) => {
        const ownBalance = Number(ownLines.reduce((n, x) => n + Number(x.debit || 0) - Number(x.credit || 0), 0).toFixed(2));
        const labels = {};
        for (const e of (config.employeeList ? config.employeeList() : [])) if (e && e.id) labels[String(e.id)] = String(e.name || "Employee").slice(0, 120) + (e.code ? " (" + e.code + ")" : "");
        send(res, 200, { ok: true, employeeId, ownBalance, labels, movements: movements.filter(x => !ownOnly || x.from_employee_id === employeeId || x.to_employee_id === employeeId) });
      }).catch(e => { console.error("Accounts cash custody read:", e.message); send(res, 502, { error: "Unable to load cash custody." }); });
      return true;
    }

    if (req.method === "POST" && p === "/api/accounts/cash-handover") {
      if (!canCollect(session)) { send(res, 403, { error: "Cash handover permission required." }); return true; }
      body(req, (err, input) => {
        if (err) return send(res, 400, { error: "Invalid handover request." });
        try {
          const recipientId = String(input && input.toEmployeeId || "").trim();
          const amount = Number(input && input.amount);
          const denominations = input && input.denominations;
          const allowedDenoms = [500, 200, 100, 50, 20, 10];
          if (!recipientId || recipientId.length > 80 || recipientId === String(session.id) || !employeeExists(recipientId)) throw new Error("Select a valid, active recipient employee.");
          if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) throw new Error("Enter a valid handover amount.");
          if (!Array.isArray(denominations) || denominations.length !== allowedDenoms.length) throw new Error("Enter all six denomination counts.");
          const seen = new Set(); let total = 0;
          for (const row of denominations) {
            const d = Number(row && row.denomination), count = Number(row && row.pieceCount);
            if (!allowedDenoms.includes(d) || seen.has(d) || !Number.isSafeInteger(count) || count < 0) throw new Error("Invalid denomination counts.");
            seen.add(d); total += d * count;
          }
          if (seen.size !== 6 || Number(total.toFixed(2)) !== Number(amount.toFixed(2))) throw new Error("Denomination total must equal the handover amount.");
          const requestKey = String(input.requestKey || "").trim();
          if (!/^[a-zA-Z0-9:_-]{12,100}$/.test(requestKey)) throw new Error("Invalid handover request reference.");
          const note = String(input.note || "").slice(0, 300);
          return rpc("gm_accounts_create_cash_handover", {
            p_request_key: requestKey, p_from_employee_id: String(session.id), p_to_employee_id: recipientId,
            p_amount: amount, p_denominations: denominations, p_note: note, p_recorded_by: String(session.id)
          }).then(result => send(res, 201, result)).catch(e => fail(res, e));
        } catch (e) { send(res, 400, { error: e.message }); }
      }, 16384);
      return true;
    }

    const handoverAction = /^\/api\/accounts\/cash-handover\/([0-9a-f-]{36})\/(confirm|dispute)$/.exec(p);
    if (req.method === "POST" && handoverAction) {
      const movementId = handoverAction[1];
      if (!canCollect(session)) { send(res, 403, { error: "Cash handover permission required." }); return true; }
      if (handoverAction[2] === "confirm") {
        rpc("gm_accounts_confirm_cash_handover", { p_movement_id: movementId, p_confirmed_by: String(session.id) })
          .then(result => send(res, 200, result)).catch(e => fail(res, e));
      } else {
        body(req, (err, input) => {
          if (err) return send(res, 400, { error: "Invalid dispute request." });
          const reason = String(input && input.reason || "").trim();
          if (!reason || reason.length > 300) return send(res, 400, { error: "Enter a dispute reason (maximum 300 characters)." });
          rpc("gm_accounts_dispute_cash_handover", { p_movement_id: movementId, p_disputed_by: String(session.id), p_reason: reason })
            .then(result => send(res, 200, result)).catch(e => fail(res, e));
        }, 8192);
      }
      return true;
    }

    if (req.method === "POST" && /^\/api\/accounts\/collections\/[^/]+\/approve$/.test(p)) {
      if (!canBill(session)) { send(res, 403, { error: "Billing permission required." }); return true; }
      const id = p.split("/")[4];
      if (!/^[0-9a-f-]{36}$/i.test(id)) { send(res, 400, { error: "Invalid collection reference." }); return true; }
      rpc("gm_accounts_approve_collection", { p_collection_id: id, p_approved_by: String(session.id).slice(0, 80) })
        .then((result) => {
          logEvent(session, "Approved collection " + id);
          send(res, 200, result);
        })
        .catch((e) => fail(res, e));
      return true;
    }
    if (req.method === "POST" && /^\/api\/accounts\/collections\/[^/]+\/reject$/.test(p)) {
      if (!canBill(session)) { send(res, 403, { error: "Billing permission required." }); return true; }
      const id = p.split("/")[4];
      if (!/^[0-9a-f-]{36}$/i.test(id)) { send(res, 400, { error: "Invalid collection reference." }); return true; }
      body(req, (err, b) => {
        const reason = !err && b && typeof b.reason === "string" ? b.reason.trim().slice(0, 300) : "";
        if (reason.length < 3) return send(res, 400, { error: "Enter a reason for rejecting this collection (at least 3 characters)." });
        rpc("gm_accounts_reject_collection", { p_collection_id: id, p_rejected_by: String(session.id).slice(0, 80), p_reason: reason })
          .then((result) => {
            logEvent(session, "Rejected collection " + id + " — Reason: " + reason);
            send(res, 200, result);
          })
          .catch((e) => fail(res, e));
      }, 2048);
      return true;
    }

    if (req.method === "POST" && /^\/api\/accounts\/collections\/[^/]+\/request-correction$/.test(p)) {
      if (!canBill(session)) { send(res, 403, { error: "Billing permission required." }); return true; }
      const id = p.split("/")[4];
      if (!/^[0-9a-f-]{36}$/i.test(id)) { send(res, 400, { error: "Invalid collection reference." }); return true; }
      body(req, (err, b) => {
        const note = !err && b && typeof b.note === "string" ? b.note.trim().slice(0, 300) : "";
        if (note.length < 3) return send(res, 400, { error: "Tell the employee what to correct (at least 3 characters)." });
        rpc("gm_accounts_request_collection_correction", { p_collection_id: id, p_requested_by: String(session.id).slice(0, 80), p_note: note })
          .then((result) => {
            logEvent(session, "Requested correction on collection " + id + " — Note: " + note);
            send(res, 200, result);
          })
          .catch((e) => fail(res, e));
      }, 2048);
      return true;
    }
    // Employee edits their OWN collection, only while it is still waiting for approval. This reuses the office
    // "request correction" step (same ledger behaviour: nothing is approved, invoice amounts are released), so the
    // existing "Correct & resubmit" screen records the fixed collection as a new one. Approved collections are locked.
    if (req.method === "POST" && /^\/api\/accounts\/collections\/[0-9a-f-]{36}\/edit$/i.test(p)) {
      if (!canCollect(session)) { send(res, 403, { error: "Collection permission required." }); return true; }
      const id = p.split("/")[4];
      rest("gm_accounts_collections?select=id,collected_by,status,visit_ref&id=eq." + id)
        .then(async (found) => {
          const row = found && found[0];
          if (!row || String(row.collected_by) !== String(session.id)) return send(res, 404, { error: "Collection not found." });
          const rows = row.visit_ref
            ? await rest("gm_accounts_collections?select=id,status&visit_ref=eq." + encodeURIComponent(row.visit_ref) + "&collected_by=eq." + encodeURIComponent(String(session.id)))
            : [row];
          if (rows.some((r) => r.status === "approved")) return send(res, 409, { error: "This collection is already approved, so it can't be edited here. Ask the office to correct it." });
          const open = rows.filter((r) => r.status === "pending_approval" || r.status === "correction_requested");
          if (!open.length) return send(res, 409, { error: "This collection can't be edited any more." });
          for (const r of open) {
            if (r.status !== "pending_approval") continue;
            await rpc("gm_accounts_request_collection_correction", { p_collection_id: r.id, p_requested_by: String(session.id).slice(0, 80), p_note: "Employee is editing this collection" });
          }
          logEvent(session, "Employee started editing collection " + id + " (before approval)");
          send(res, 200, { ok: true, fixId: open[0].id });
        })
        .catch((e) => fail(res, e));
      return true;
    }
    // Employee changes their mind after tapping Edit: put the collection back to "pending approval" as it was.
    // The database function refuses unless the hold was started by the employee and the invoice amount is still free.
    if (req.method === "POST" && /^\/api\/accounts\/collections\/[0-9a-f-]{36}\/cancel-edit$/i.test(p)) {
      if (!canCollect(session)) { send(res, 403, { error: "Collection permission required." }); return true; }
      const id = p.split("/")[4];
      rest("gm_accounts_collections?select=id,collected_by,status,visit_ref&id=eq." + id)
        .then(async (found) => {
          const row = found && found[0];
          if (!row || String(row.collected_by) !== String(session.id)) return send(res, 404, { error: "Collection not found." });
          const rows = row.visit_ref
            ? await rest("gm_accounts_collections?select=id,status&visit_ref=eq." + encodeURIComponent(row.visit_ref) + "&collected_by=eq." + encodeURIComponent(String(session.id)))
            : [row];
          const ids = rows.filter((r) => r.status === "correction_requested").map((r) => r.id);
          if (!ids.length) return send(res, 409, { error: "This collection is not on hold." });
          await rpc("gm_accounts_cancel_collection_edit", { p_collection_ids: ids, p_user: String(session.id) });
          logEvent(session, "Employee cancelled editing collection " + id + " (put back to pending approval)");
          send(res, 200, { ok: true });
        })
        .catch((e) => fail(res, e));
      return true;
    }
    send(res, 404, { error: "Accounts endpoint not found." });
    return true;
  }
  // When a bill is marked Delivered the ledger invoice is created right away (amount from today's plan, no photo needed),
  // so Accounts no longer depends on the employee finishing the Collect payment sheet. Safe to repeat: the database
  // function returns the existing invoice, and (customer, invoice no.) is unique.
  const ensuredDelivery = new Set();
  async function ensureDeliveredInvoices(workerId, rec) {
    if (!URL || !KEY || !rec || !Array.isArray(rec.shops)) return;
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    for (const sh of rec.shops) {
      if (!sh || sh.status !== "delivered") continue;
      const code = String(sh.code || sh.customerCode || "").trim();
      const invoiceNo = String(sh.billNo || "").trim();
      if (!code || !invoiceNo) continue;
      const mark = today + "|" + code + "|" + invoiceNo;
      if (ensuredDelivery.has(mark)) continue;
      const customer = customerLookup(code);
      const stop = planStopFor({ role: "worker", id: workerId }, code, invoiceNo);
      if (!customer || !stop) continue;
      const amount = Math.round(Number(stop.amount));
      if (!(amount > 0)) continue;
      try {
        await rpc("gm_accounts_create_delivery_invoice", {
          p_customer_code: code,
          p_customer_name: String(customer.name || customer.shopName || "Customer").slice(0, 120),
          p_invoice_no: invoiceNo,
          p_invoice_date: today,
          p_amount: amount,
          p_evidence_path: NO_PHOTO,
          p_created_by: String(workerId).slice(0, 80),
        });
        ensuredDelivery.add(mark);
      } catch (e) {
        console.error("Delivery invoice auto-create (" + invoiceNo + "):", e.message); // tried again on the next save
      }
    }
  }
  return { handle, ensureDeliveredInvoices };
}

module.exports = { createAccountsRoutes };