/* ==========================================================
   api.js – all communication with the existing FastAPI backend.
   Only the real endpoints from main.py are used:
     GET  /health      GET  /products?q=&limit=
     POST /predict     POST /forecast
   ========================================================== */

// ONE place to change the backend address.
// The page and the API run on the same server, so no address is needed.
// (If you host the page somewhere else, put the API address here, for example "https://abc.ngrok-free.app")
const API_BASE_URL = "";

/** Error type that carries a friendly message plus a 'kind' for the UI. */
class ApiError extends Error {
  constructor(message, kind, status) {
    super(message);
    this.kind = kind;     // "network" | "validation" | "not_found" | "server"
    this.status = status;
  }
}

/** Turn FastAPI's error body (string or list of validation errors) into readable text. */
function readableDetail(detail) {
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    return detail
      .map((d) => `${(d.loc || []).slice(1).join(".") || "input"}: ${d.msg}`)
      .join("; ");
  }
  return "Unexpected error from the server.";
}

/** Generic fetch wrapper with timeout + consistent error handling. */
async function apiRequest(path, { method = "GET", body, timeoutMs = 20000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(API_BASE_URL + path, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (err) {
    // fetch() only throws for network problems (server off, wrong URL, CORS blocked, timeout)
    throw new ApiError(
      `Cannot reach the server. Make sure it is running (python -m uvicorn main:app) and try again.`,
      "network"
    );
  } finally {
    clearTimeout(timer);
  }

  let data = null;
  try { data = await response.json(); } catch (_) { /* body was not JSON */ }

  if (!response.ok) {
    const msg = readableDetail(data && data.detail);
    if (response.status === 404) throw new ApiError(msg, "not_found", 404);
    if (response.status === 422) throw new ApiError(msg, "validation", 422);
    throw new ApiError(msg || "The server had a problem. Please try again.", "server", response.status);
  }
  return data;
}

const api = {
  health: () => apiRequest("/health", { timeoutMs: 6000 }),
  // returns [{stock_code, description}] – backend searches the product NAME only
  products: (q = "", limit = 10) =>
    apiRequest(`/products?q=${encodeURIComponent(q)}&limit=${limit}`),
  // body: {stock_code, current_stock, lead_time_days}
  predict: (body) => apiRequest("/predict", { method: "POST", body }),
  forecast: (body) => apiRequest("/forecast", { method: "POST", body }),
  dashboard: () => apiRequest("/dashboard"),
  stock: (params) => apiRequest("/stock?" + new URLSearchParams(params).toString()),
  saveStock: (body) => apiRequest("/stock", { method: "POST", body }),
  resetStock: () => apiRequest("/stock/reset-sample", { method: "POST", timeoutMs: 60000 }),
  seasonAlerts: (limit, offset) => apiRequest(`/season-alerts?limit=${limit}&offset=${offset}`),
};

/**
 * The backend's /products endpoint only searches product names. To also support
 * searching by STOCK CODE without changing the backend, we ask /forecast for that code
 * (stock 0 – used only to confirm the code exists and read its description).
 */
async function lookupByCode(code) {
  try {
    const r = await api.forecast({ stock_code: code, current_stock: 0, lead_time_days: 7 });
    return { stock_code: r.stock_code, description: r.description };
  } catch (err) {
    if (err.kind === "not_found") return null;
    throw err;
  }
}

/** Search by name AND code. Returns a de-duplicated list. */
async function searchProducts(term) {
  const q = term.trim();
  if (!q) return api.products("", 20); // no text → best sellers
  const looksLikeCode = /^[A-Za-z0-9]{3,10}$/.test(q);
  const [byName, byCode] = await Promise.all([
    api.products(q, 20),
    looksLikeCode ? lookupByCode(q) : Promise.resolve(null),
  ]);
  const list = byCode ? [byCode, ...byName] : byName;
  const seen = new Set();
  return list.filter((p) => (seen.has(p.stock_code) ? false : seen.add(p.stock_code)));
}

/** Weekly sales history exported from Online Retail.csv (static file – see README). */
let _historyPromise = null;
function loadHistory() {
  if (!_historyPromise) {
    _historyPromise = fetch("data/weekly_sales.json")
      .then((r) => { if (!r.ok) throw new Error("missing"); return r.json(); })
      .catch(() => null); // history is optional – charts show a notice if missing
  }
  return _historyPromise;
}
