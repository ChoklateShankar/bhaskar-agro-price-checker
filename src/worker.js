const CURRENT_KEY = "catalog:current";
const BACKUP_PREFIX = "backup:";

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
        let catalog = await env.CATALOG_KV.get(CURRENT_KEY, "json");
        let source = "kv";

        if (!catalog) {
          catalog = await getBaselineCatalog(request, env);
          catalog.updated_at = catalog.updated_at || new Date().toISOString();
          source = "baseline";
          ctx.waitUntil(env.CATALOG_KV.put(CURRENT_KEY, JSON.stringify(catalog)));
        }

        return jsonResponse({ ok: true, source, catalog });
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
