const CURRENT_KEY = "catalog:current";
const BACKUP_PREFIX = "backup:";
const SHEET_ID = "1z2oWPT906UR_R75G_EiRJtJ-4a57fGhmOCFaal679fo";
const PRICE_SHEET_CSV_URL = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&sheet=Price_List`;
const TERMS_SHEET_CSV_URL = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&sheet=Terms_and_Conditions`;

const EXPECTED_COLUMNS = [
  "SKU_ID", "Category", "S_No", "Group", "Brand_Name",
  "Technical_Composition", "Pack_Size", "Per_Case_Qty",
  "Basic_Price", "GST_Per_Unit", "Price_Incl_GST", "MRP",
  "Case_Value_Incl_GST", "Notes"
];

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function summarizeProducts(products, existingMeta = {}) {
  const brands = new Set();
  const categories = {};
  for (const p of products) {
    if (p.Brand_Name) brands.add(p.Brand_Name);
    const cat = p.Category || "Other";
    categories[cat] = (categories[cat] || 0) + 1;
  }
  return {
    ...existingMeta,
    total_records: products.length,
    unique_brands: brands.size,
    categories
  };
}

function parseNum(raw, fallback = 0) {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : fallback;
  }
  if (raw === null || raw === undefined) return fallback;
  const cleaned = String(raw).replace(/[₹,\s]/g, "").trim();
  if (!cleaned) return fallback;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : fallback;
}

function computeDiscrepancyNote(p) {
  const basic = Number(p.Basic_Price);
  const gst = Number(p.GST_Per_Unit);
  const incl = Number(p.Price_Incl_GST);
  const perCase = Number(p.Per_Case_Qty);
  const caseVal = Number(p.Case_Value_Incl_GST);

  const unitDiff = Math.abs((basic + gst) - incl);
  const caseDiff = Math.abs((perCase * incl) - caseVal);
  const issues = [];

  if (unitDiff > 0.005) {
    const calcUnit = (Math.round(basic * 100) + Math.round(gst * 100)) / 100;
    issues.push(
      `Excel Price Incl. GST is ₹${incl.toFixed(2)} (Basic ₹${basic.toFixed(2)} + GST ₹${gst.toFixed(2)} = ₹${calcUnit.toFixed(2)}; Excel value preserved)`
    );
  }
  if (caseDiff > 0.01) {
    const calcCase = (perCase * Math.round(incl * 100)) / 100;
    issues.push(
      `Excel Case Value is ₹${caseVal.toFixed(2)} (${perCase} × ₹${incl.toFixed(2)} = ₹${calcCase.toFixed(2)}; Excel value preserved)`
    );
  }
  return issues.join(" | ");
}

function parseCsvRows(csvText) {
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i];
    const next = csvText[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" && next === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i++;
    } else if (ch === "\n" || ch === "\r") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function parseSheetProducts(csvText) {
  const rows = parseCsvRows(csvText);
  if (!rows || rows.length < 2) {
    throw new Error("Google Sheet Price_List returned no data rows.");
  }

  const headers = rows[0].slice(0, EXPECTED_COLUMNS.length).map((h) => String(h || "").trim());
  if (headers.join("|") !== EXPECTED_COLUMNS.join("|")) {
    throw new Error(`Unexpected sheet headers: ${headers.join(", ")}`);
  }

  const products = [];
  const seenSkus = new Set();

  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const hasAnyValue = EXPECTED_COLUMNS.some((_, idx) => String(row[idx] || "").trim() !== "");
    if (!hasAnyValue) continue;

    const skuId = Math.trunc(parseNum(row[0], NaN));
    if (!Number.isInteger(skuId) || skuId <= 0) {
      throw new Error(`Invalid SKU_ID on sheet row ${r + 1}.`);
    }
    if (seenSkus.has(skuId)) {
      throw new Error(`Duplicate SKU_ID ${skuId} on sheet row ${r + 1}.`);
    }
    seenSkus.add(skuId);

    const brandName = String(row[4] || "").trim();
    const packSize = String(row[6] || "").trim();
    const perCaseQty = parseNum(row[7], 0);
    if (!brandName || !packSize || perCaseQty <= 0) {
      throw new Error(`Missing brand, pack size, or case quantity for SKU_ID ${skuId}.`);
    }

    const item = {
      SKU_ID: skuId,
      Category: String(row[1] || "").trim(),
      S_No: Math.trunc(parseNum(row[2], 0)),
      Group: String(row[3] || "").trim(),
      Brand_Name: brandName,
      Technical_Composition: String(row[5] || "").trim(),
      Pack_Size: packSize,
      Per_Case_Qty: perCaseQty,
      Basic_Price: parseNum(row[8], 0),
      GST_Per_Unit: parseNum(row[9], 0),
      Price_Incl_GST: parseNum(row[10], 0),
      MRP: parseNum(row[11], 0),
      Case_Value_Incl_GST: parseNum(row[12], 0),
      Notes: String(row[13] || "").trim()
    };

    const note = computeDiscrepancyNote(item);
    if (note) {
      item.discrepancy_note = note;
    }

    products.push(item);
  }

  if (products.length === 0) {
    throw new Error("Google Sheet Price_List had zero valid product rows.");
  }

  return products;
}

function parseSheetTerms(csvText, fallbackTerms = {}) {
  const rows = parseCsvRows(csvText);
  if (!rows || rows.length < 4) return fallbackTerms;

  const clauses = [];
  for (let i = 0; i < rows.length; i++) {
    const col0 = String(rows[i][0] || "").trim();
    const col1 = String(rows[i][1] || "").trim();
    const num = Number(col0);
    if (Number.isInteger(num) && num > 0 && col1) {
      clauses.push({ clause: num, text: col1 });
    }
  }

  return {
    ...fallbackTerms,
    company: String((rows[0] && rows[0][0]) || "").trim() || fallbackTerms.company || "",
    subtitle: String((rows[1] && rows[1][0]) || "").trim() || fallbackTerms.subtitle || "",
    effective_date: String((rows[3] && rows[3][1]) || "").trim() || fallbackTerms.effective_date || "",
    applicable_states: String((rows[3] && rows[3][3]) || "").trim() || fallbackTerms.applicable_states || "",
    currency: String((rows[4] && rows[4][1]) || "").trim() || fallbackTerms.currency || "INR (₹)",
    pricing_basis: String((rows[4] && rows[4][3]) || "").trim() || fallbackTerms.pricing_basis || "",
    clauses: clauses.length > 0 ? clauses : (fallbackTerms.clauses || [])
  };
}

function hasCatalogChanged(prevProducts, nextProducts) {
  if (!Array.isArray(prevProducts) || prevProducts.length !== nextProducts.length) {
    return true;
  }
  const fields = [
    "SKU_ID", "Category", "S_No", "Group", "Brand_Name",
    "Technical_Composition", "Pack_Size", "Per_Case_Qty",
    "Basic_Price", "GST_Per_Unit", "Price_Incl_GST", "MRP",
    "Case_Value_Incl_GST", "Notes", "discrepancy_note"
  ];
  for (let i = 0; i < nextProducts.length; i++) {
    const a = prevProducts[i];
    const b = nextProducts[i];
    for (const f of fields) {
      if (String(a[f] ?? "") !== String(b[f] ?? "")) {
        return true;
      }
    }
  }
  return false;
}

async function fetchCatalogFromGoogleSheet(existingCatalog, request, env) {
  const cacheBust = Date.now();
  const priceUrl = `${PRICE_SHEET_CSV_URL}&_cb=${cacheBust}`;
  const priceRes = await fetch(priceUrl, {
    headers: { "User-Agent": "BhaskarAgroPriceChecker/1.0" },
    cf: { cacheTtl: 0, cacheEverything: false }
  });

  if (!priceRes.ok) {
    throw new Error(`Google Sheet Price_List fetch failed (${priceRes.status})`);
  }

  const priceCsv = await priceRes.text();
  const products = parseSheetProducts(priceCsv);

  let terms = (existingCatalog && existingCatalog.terms) || {};
  try {
    const baseline = await getBaselineCatalog(request, env);
    terms = { ...(baseline.terms || {}), ...terms };
  } catch (_) {}

  try {
    const termsRes = await fetch(`${TERMS_SHEET_CSV_URL}&_cb=${cacheBust}`, {
      headers: { "User-Agent": "BhaskarAgroPriceChecker/1.0" },
      cf: { cacheTtl: 0, cacheEverything: false }
    });
    if (termsRes.ok) {
      const termsCsv = await termsRes.text();
      terms = parseSheetTerms(termsCsv, terms);
    }
  } catch (_) {}

  return {
    meta: summarizeProducts(products, {
      ...(existingCatalog && existingCatalog.meta ? existingCatalog.meta : {}),
      source_type: "google_sheet",
      sheet_id: SHEET_ID
    }),
    terms,
    products
  };
}

function validateCatalogPayload(body) {
  if (!body || !Array.isArray(body.products) || body.products.length === 0) {
    return "Catalog payload must include a non-empty 'products' array.";
  }
  const seenSkus = new Set();
  for (let i = 0; i < body.products.length; i++) {
    const p = body.products[i];
    const sku = Number(p && p.SKU_ID);
    if (!Number.isInteger(sku) || sku <= 0) {
      return `Invalid SKU_ID at index ${i}.`;
    }
    if (seenSkus.has(sku)) {
      return `Duplicate SKU_ID ${sku} found.`;
    }
    seenSkus.add(sku);
    if (!p.Brand_Name || !String(p.Brand_Name).trim()) {
      return `Missing Brand_Name for SKU_ID ${sku}.`;
    }
    if (!p.Pack_Size || !String(p.Pack_Size).trim()) {
      return `Missing Pack_Size for SKU_ID ${sku}.`;
    }
    const perCase = Number(p.Per_Case_Qty);
    if (!Number.isFinite(perCase) || perCase <= 0) {
      return `Invalid Per_Case_Qty for SKU_ID ${sku}.`;
    }
    const numFields = ["Basic_Price", "GST_Per_Unit", "Price_Incl_GST", "MRP", "Case_Value_Incl_GST"];
    for (const f of numFields) {
      const val = Number(p[f]);
      if (!Number.isFinite(val) || val < 0) {
        return `Invalid ${f} for SKU_ID ${sku}.`;
      }
    }
  }
  return null;
}

async function getBaselineCatalog(request, env) {
  const baselineUrl = new URL("/baseline-catalog.json", request.url);
  const assetRes = await env.ASSETS.fetch(new Request(baselineUrl));
  if (!assetRes.ok) {
    throw new Error(`Failed to load baseline-catalog.json (${assetRes.status})`);
  }
  return assetRes.json();
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (!pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    if (!env.CATALOG_KV) {
      console.error(JSON.stringify({ message: "CATALOG_KV binding missing", path: pathname }));
      return jsonResponse(
        {
          ok: false,
          error: "CATALOG_KV binding is not configured on this Worker."
        },
        500
      );
    }

    try {
      if (pathname === "/api/catalog" && request.method === "GET") {
        const storedCatalog = await env.CATALOG_KV.get(CURRENT_KEY, "json");
        const nowIso = new Date().toISOString();

        try {
          const sheetCatalog = await fetchCatalogFromGoogleSheet(storedCatalog, request, env);
          const changed = hasCatalogChanged(storedCatalog && storedCatalog.products, sheetCatalog.products);

          if (!storedCatalog) {
            const initialCatalog = {
              ...sheetCatalog,
              updated_at: nowIso
            };
            await env.CATALOG_KV.put(CURRENT_KEY, JSON.stringify(initialCatalog));
            return jsonResponse({
              ok: true,
              source: "google_sheet",
              synced_now: true,
              catalog: initialCatalog
            });
          }

          if (changed) {
            const backupKey = `${BACKUP_PREFIX}${nowIso}`;
            await env.CATALOG_KV.put(
              backupKey,
              JSON.stringify({
                backed_up_at: nowIso,
                reason: "google-sheet-sync",
                catalog: storedCatalog
              })
            );

            const updatedCatalog = {
              ...sheetCatalog,
              updated_at: nowIso
            };
            await env.CATALOG_KV.put(CURRENT_KEY, JSON.stringify(updatedCatalog));

            return jsonResponse({
              ok: true,
              source: "google_sheet",
              synced_now: true,
              backup_key: backupKey,
              catalog: updatedCatalog
            });
          }

          return jsonResponse({
            ok: true,
            source: "google_sheet",
            synced_now: true,
            catalog: storedCatalog
          });
        } catch (sheetErr) {
          console.error(
            JSON.stringify({
              message: "google sheet fetch failed, using fallback",
              error: sheetErr instanceof Error ? sheetErr.message : String(sheetErr)
            })
          );

          if (storedCatalog) {
            return jsonResponse({
              ok: true,
              source: "kv_fallback",
              warning: sheetErr instanceof Error ? sheetErr.message : "Google Sheet unreachable",
              catalog: storedCatalog
            });
          }

          const baseline = await getBaselineCatalog(request, env);
          baseline.updated_at = baseline.updated_at || nowIso;
          ctx.waitUntil(env.CATALOG_KV.put(CURRENT_KEY, JSON.stringify(baseline)));
          return jsonResponse({
            ok: true,
            source: "baseline_fallback",
            warning: sheetErr instanceof Error ? sheetErr.message : "Google Sheet unreachable",
            catalog: baseline
          });
        }
      }

      if (pathname === "/api/catalog" && (request.method === "PUT" || request.method === "POST")) {
        const body = await request.json();
        const validationError = validateCatalogPayload(body);
        if (validationError) {
          return jsonResponse({ ok: false, error: validationError }, 400);
        }

        let previousCatalog = await env.CATALOG_KV.get(CURRENT_KEY, "json");
        if (!previousCatalog) {
          previousCatalog = await getBaselineCatalog(request, env);
        }

        const nowIso = new Date().toISOString();
        const backupKey = `${BACKUP_PREFIX}${nowIso}`;
        const backupRecord = {
          backed_up_at: nowIso,
          reason: body.reason || "update",
          catalog: previousCatalog
        };
        await env.CATALOG_KV.put(backupKey, JSON.stringify(backupRecord));

        const nextCatalog = {
          meta: summarizeProducts(body.products, {
            ...(previousCatalog.meta || {}),
            ...(body.meta || {})
          }),
          terms: body.terms || previousCatalog.terms || {},
          products: body.products,
          updated_at: nowIso
        };

        await env.CATALOG_KV.put(CURRENT_KEY, JSON.stringify(nextCatalog));

        console.log(
          JSON.stringify({
            message: "catalog updated",
            backupKey,
            records: nextCatalog.products.length,
            reason: backupRecord.reason
          })
        );

        return jsonResponse({
          ok: true,
          backup_key: backupKey,
          catalog: nextCatalog
        });
      }

      if (pathname === "/api/backups" && request.method === "GET") {
        const listed = await env.CATALOG_KV.list({ prefix: BACKUP_PREFIX, limit: 100 });
        const keys = (listed.keys || [])
          .map((k) => k.name)
          .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
          .slice(0, 25)
          .map((name) => ({
            key: name,
            timestamp: name.slice(BACKUP_PREFIX.length)
          }));

        return jsonResponse({ ok: true, backups: keys });
      }

      if (pathname === "/api/restore" && request.method === "POST") {
        const body = await request.json();
        const key = body && typeof body.key === "string" ? body.key : "";
        if (!key.startsWith(BACKUP_PREFIX)) {
          return jsonResponse({ ok: false, error: "Invalid backup key." }, 400);
        }

        const backupPayload = await env.CATALOG_KV.get(key, "json");
        if (!backupPayload || !backupPayload.catalog || !Array.isArray(backupPayload.catalog.products)) {
          return jsonResponse({ ok: false, error: "Backup snapshot not found or invalid." }, 404);
        }

        const currentCatalog = await env.CATALOG_KV.get(CURRENT_KEY, "json");
        const nowIso = new Date().toISOString();
        let safetyBackupKey = null;

        if (currentCatalog) {
          safetyBackupKey = `${BACKUP_PREFIX}${nowIso}`;
          await env.CATALOG_KV.put(
            safetyBackupKey,
            JSON.stringify({
              backed_up_at: nowIso,
              reason: `pre-restore (${key})`,
              catalog: currentCatalog
            })
          );
        }

        const restoredCatalog = {
          ...backupPayload.catalog,
          meta: summarizeProducts(backupPayload.catalog.products, backupPayload.catalog.meta || {}),
          updated_at: nowIso
        };

        await env.CATALOG_KV.put(CURRENT_KEY, JSON.stringify(restoredCatalog));

        console.log(
          JSON.stringify({
            message: "catalog restored",
            restoredFrom: key,
            safetyBackupKey,
            records: restoredCatalog.products.length
          })
        );

        return jsonResponse({
          ok: true,
          restored_from: key,
          safety_backup_key: safetyBackupKey,
          catalog: restoredCatalog
        });
      }

      return jsonResponse({ ok: false, error: "Not found." }, 404);
    } catch (err) {
      console.error(
        JSON.stringify({
          message: "api request failed",
          path: pathname,
          method: request.method,
          error: err instanceof Error ? err.message : String(err)
        })
      );
      return jsonResponse(
        {
          ok: false,
          error: err instanceof Error ? err.message : "Internal server error"
        },
        500
      );
    }
  }
};
