/* ==========================================================
   app.js – RetailInsight main application (index.html)
   Sections:
     1. Small helpers (DOM, formatting, toasts, dialogs)
     2. State: prediction cache (stock is saved in MySQL by the server)
     3. Charts helper
     4. Navigation + API status
     5. Reusable product search
     6. Page: Dashboard
     7. Page: Check a Product
     8. Page: My Stock
     9. Page: Season Alerts
    10. Start-up
   ========================================================== */

/* ---------------------------------------------------------
   1. HELPERS
   --------------------------------------------------------- */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** Escape text before putting it into innerHTML (API text and user text are never trusted). */
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const fmt = (n, digits = 0) =>
  n === null || n === undefined || Number.isNaN(Number(n))
    ? "—"
    : Number(n).toLocaleString("en-US", { maximumFractionDigits: digits });

const fmtDate = (iso) =>
  new Date(iso + "T00:00:00").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "2-digit" });

const RISK_COLORS = { HIGH: "#dc2626", MEDIUM: "#d97706", LOW: "#059669" };
const RISK_ORDER = { HIGH: 3, MEDIUM: 2, LOW: 1 };
const money = (n) => "£" + fmt(n || 0);
const abcBadge = (c) => `<span class="abc ${esc(c)}" title="Class ${esc(c)}">${esc(c)}</span>`;
const badge = (risk) => `<span class="badge ${esc(risk || "NONE")}">${esc(risk || "—")}</span>`;
const spinnerBlock = (text) => `<div class="loading-block"><div class="spinner dark"></div>${esc(text)}</div>`;
const emptyBlock = (icon, title, text) =>
  `<div class="empty"><div class="big">${icon}</div><b>${esc(title)}</b>${text ? `<span>${text}</span>` : ""}</div>`;
const noticeBlock = (type, html) => `<div class="notice ${type}">${html}</div>`;

/** Friendly text for any error thrown by api.js. */
const errorMessage = (err) => (err && err.message) || "Something went wrong. Please try again.";

function toast(message, type = "info") {
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = message;
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

/** Put a button into / out of its loading state. */
function setBusy(btn, busy, busyText = "Working…") {
  if (busy) {
    btn.dataset.label = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner"></span> ${esc(busyText)}`;
  } else {
    btn.disabled = false;
    if (btn.dataset.label) btn.innerHTML = btn.dataset.label;
  }
}

/** Generic modal. `html` is the inner content; returns the backdrop element. */
function openModal(html) {
  closeModal();
  const back = document.createElement("div");
  back.className = "modal-backdrop";
  back.id = "modalBackdrop";
  back.innerHTML = `<div class="modal" role="dialog" aria-modal="true">${html}</div>`;
  back.addEventListener("mousedown", (e) => { if (e.target === back) closeModal(); });
  document.body.appendChild(back);
  return back;
}
function closeModal() { const m = $("#modalBackdrop"); if (m) m.remove(); }

/** Confirmation dialog → resolves true / false. */
function confirmDialog({ title, message, confirmText = "Confirm", danger = false }) {
  return new Promise((resolve) => {
    const m = openModal(`
      <h3>${esc(title)}</h3><p>${esc(message)}</p>
      <div class="modal-actions">
        <button class="btn btn-ghost" data-act="no">Cancel</button>
        <button class="btn ${danger ? "btn-danger" : "btn-primary"}" data-act="yes">${esc(confirmText)}</button>
      </div>`);
    m.addEventListener("click", (e) => {
      const act = e.target.dataset && e.target.dataset.act;
      if (act) { closeModal(); resolve(act === "yes"); }
    });
  });
}

/** Validate stock + lead-time values (same rules as the backend). Returns {ok, errors, values}. */
function validateStockInputs(stockRaw, leadRaw) {
  const errors = {};
  const stock = Number(stockRaw);
  const lead = Number(leadRaw);
  if (String(stockRaw).trim() === "" || Number.isNaN(stock)) errors.stock = "Enter the number of units you have now.";
  else if (stock < 0) errors.stock = "Stock cannot be negative.";
  else if (stock > 10000000) errors.stock = "That number looks too large.";
  if (String(leadRaw).trim() === "" || Number.isNaN(lead)) errors.lead = "Enter the supplier lead time in days.";
  else if (!Number.isInteger(lead)) errors.lead = "Use a whole number of days.";
  else if (lead < 1 || lead > 90) errors.lead = "Lead time must be between 1 and 90 days.";
  return { ok: Object.keys(errors).length === 0, errors, values: { stock, lead } };
}

/** Run `worker` over items with limited parallelism (keeps the server happy). */
async function pool(items, worker, limit = 4) {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; await worker(items[i], i); }
  });
  await Promise.all(runners);
}

/* ---------------------------------------------------------
   2. STATE – saved stock lives in the MySQL database (through the API)
   --------------------------------------------------------- */

/** Prediction cache: avoids calling the API again for identical inputs. */
const analysisCache = new Map();
const cacheKey = (i) => `${i.stock_code}|${i.current_stock}|${i.lead_time_days}`;

/** Calls /predict and /forecast together for one inventory item. */
async function analyze(item) {
  const key = cacheKey(item);
  if (analysisCache.has(key)) return analysisCache.get(key);
  const body = { stock_code: item.stock_code, current_stock: item.current_stock, lead_time_days: item.lead_time_days };
  const [p, f] = await Promise.allSettled([api.predict(body), api.forecast(body)]);
  const result = {
    predict: p.status === "fulfilled" ? p.value : null,
    forecast: f.status === "fulfilled" ? f.value : null,
    error: p.status === "rejected" ? p.reason : f.status === "rejected" ? f.reason : null,
  };
  if (result.predict || result.forecast) analysisCache.set(key, result); // never cache total failures
  return result;
}

/* ---------------------------------------------------------
   3. CHARTS
   --------------------------------------------------------- */
if (window.Chart) {
  Chart.defaults.font.family = '"Inter", system-ui, sans-serif';
  Chart.defaults.color = "#64748b";
  Chart.defaults.maintainAspectRatio = false;
  Chart.defaults.responsive = true;
}
const charts = {};
/** Create (or replace) a chart on the canvas with the given id. */
function makeChart(id, config) {
  if (!window.Chart) { setChartMessage(id, "Chart library could not be loaded (check your internet connection)."); return; }
  if (charts[id]) charts[id].destroy();
  setChartMessage(id, null);
  charts[id] = new Chart($("#" + id), config);
}
/** Show a message instead of a chart (empty / error states). Pass null to remove it. */
function setChartMessage(id, message) {
  const canvas = $("#" + id);
  const box = canvas.parentElement;
  let msg = $(".chart-msg", box);
  if (message) {
    if (charts[id]) { charts[id].destroy(); delete charts[id]; }
    canvas.style.display = "none";
    if (!msg) { msg = document.createElement("div"); msg.className = "empty chart-msg"; box.appendChild(msg); }
    msg.textContent = message;
  } else {
    canvas.style.display = "";
    if (msg) msg.remove();
  }
}

/* ---------------------------------------------------------
   4. NAVIGATION + API STATUS
   --------------------------------------------------------- */
const PAGE_TITLES = { dashboard: "Dashboard", check: "Check a Product", stock: "My Stock", season: "Season Alerts", how: "How It Works" };
const pageHandlers = {};   // filled in below: page name → function run each time the page opens
let currentPage = "dashboard";

function showPage(name) {
  if (!PAGE_TITLES[name]) name = "dashboard";
  currentPage = name;
  $$(".page").forEach((p) => p.classList.toggle("active", p.id === "page-" + name));
  $$("#nav button").forEach((b) => b.classList.toggle("active", b.dataset.page === name));
  $("#pageTitle").textContent = PAGE_TITLES[name];
  $("#sidebar").classList.remove("open");
  history.replaceState(null, "", "#" + name);
  window.scrollTo({ top: 0 });
  if (pageHandlers[name]) pageHandlers[name]();
}

async function checkApi() {
  const dot = $("#apiDot"), txt = $("#apiText");
  try {
    const h = await api.health();
    dot.className = "dot ok";
    txt.textContent = `Server online · ${fmt(h.products_available)} products`;
    const db = h.database || {};
    $("#dbText").textContent = db.ok ? `Database: ${db.type}` : "Database offline";
    return h;
  } catch (err) {
    dot.className = "dot bad";
    txt.textContent = "Server offline";
    $("#dbText").textContent = "Database offline";
    return null;
  }
}

/* ---------------------------------------------------------
   5. REUSABLE PRODUCT SEARCH (used by Check a Product and Season Alerts)
   --------------------------------------------------------- */
function bindProductSearch({ input, button, results, onPick, emptyTerm = true }) {
  let timer;
  let counter = 0; // ignore out-of-date responses

  async function run() {
    const term = input.value;
    const mine = ++counter;
    results.innerHTML = spinnerBlock("Searching products…");
    try {
      const items = await searchProducts(term);
      if (mine !== counter) return;
      if (!items.length) {
        results.innerHTML = emptyBlock("🔎", "No products found", `Nothing matches “${esc(term)}”. Try a different word or the exact stock code.`);
        return;
      }
      const heading = term.trim() ? `${items.length} match${items.length > 1 ? "es" : ""}` : "Best-selling products";
      results.innerHTML = `<p class="sub" style="margin:10px 0 6px">${heading} – click one to select</p>
        <div class="search-results">${items.map((p) => `
          <div class="result-item" data-code="${esc(p.stock_code)}" data-desc="${esc(p.description)}">
            <span>${esc(p.description || "(no description)")}</span><span class="code">${esc(p.stock_code)}</span>
          </div>`).join("")}</div>`;
    } catch (err) {
      if (mine !== counter) return;
      results.innerHTML = noticeBlock("error", `<b>Search failed.</b> ${esc(errorMessage(err))}`);
    }
  }

  button.addEventListener("click", run);
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); run(); } });
  input.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(run, 450); });
  results.addEventListener("click", (e) => {
    const row = e.target.closest(".result-item");
    if (row) onPick({ stock_code: row.dataset.code, description: row.dataset.desc });
  });
  return run;
}

/* ---------------------------------------------------------
   6. PAGE: DASHBOARD  (one call: /dashboard)
   --------------------------------------------------------- */
const shorten = (s, n) => (s && s.length > n ? s.slice(0, n - 1).trim() + "…" : s || "");
const daysText = (d) => (d === null || d === undefined ? "90+ days" : `${fmt(d, 0)} ${Math.round(d) === 1 ? "day" : "days"}`);

async function renderDashboard() {
  const notice = $("#dashNotice");
  notice.innerHTML = "";
  let d;
  try { d = await api.dashboard(); }
  catch (err) {
    notice.innerHTML = noticeBlock("error", `<b>Cannot load the dashboard.</b> ${esc(errorMessage(err))}`);
    return;
  }
  checkApi();

  $("#sTotal").textContent = fmt(d.products_tracked);
  $("#sHigh").textContent = fmt(d.risk.high);
  $("#sMed").textContent = fmt(d.risk.medium);
  $("#sLow").textContent = fmt(d.risk.low);
  $("#sSeason").textContent = fmt(d.season_total);
  $("#sMoney").textContent = money(d.money_at_risk);
  $("#sMoneyHint").textContent = `Sales you can lose on ${fmt(d.money_at_risk_items)} products if stock runs out`;
  $("#sStuck").textContent = money(d.dead.stuck_cash);
  $("#sStuckHint").textContent = `${fmt(d.dead.count)} products with no sale for ${d.dead.weeks}+ weeks`;
  if (d.sample_rows > 0) {
    notice.innerHTML = noticeBlock("info", `<b>Sample stock.</b> The dataset has no stock column, so the stock numbers of ${fmt(d.sample_rows)} products are sample data. You can change any product in <a href="#stock" data-go="stock">My Stock</a>.`);
  }

  // Chart 1: real weekly sales + the model's next 4 weeks (all products added up)
  renderTrendChart(d);

  // Chart 2: risk doughnut
  makeChart("chRisk", {
    type: "doughnut",
    data: { labels: ["HIGH", "MEDIUM", "LOW"], datasets: [{ data: [d.risk.high, d.risk.medium, d.risk.low], backgroundColor: [RISK_COLORS.HIGH, RISK_COLORS.MEDIUM, RISK_COLORS.LOW], borderWidth: 3, borderColor: "#fff" }] },
    options: { cutout: "62%", plugins: { legend: { position: "bottom" } } },
  });

  // List 1: needs attention (max 5)
  $("#urgentList").innerHTML = d.urgent.length
    ? d.urgent.map((i) => `<li><div class="grow"><span class="name">${esc(i.description)}</span><small>${esc(i.stock_code)} · ${esc(daysText(i.days_of_stock_left))} left</small></div>${badge(i.risk)}</li>`).join("")
    : `<li>${emptyBlock("✅", "All clear", "No product is at HIGH or MEDIUM risk.")}</li>`;
  const more = d.risk.high + d.risk.medium;
  $("#urgentFoot").innerHTML = more > 5 ? `<a href="#stock" data-go="stock" data-filter="HIGH">View all ${fmt(d.risk.high)} high-risk products →</a>` : `<a href="#stock" data-go="stock">Open My Stock →</a>`;

  // List 2: season soon (max 5)
  $("#seasonList5").innerHTML = d.season_top.length
    ? d.season_top.map((a) => `<li><div class="grow"><span class="name">${esc(a.description)}</span><small>${esc(a.stock_code)} · ${a.weeks_away === 0 ? "busy now" : "starts about " + fmtDate(a.usual_peak_start)}</small></div><span class="num">${fmt(a.next_4_weeks)} <small>units</small></span></li>`).join("")
    : `<li>${emptyBlock("🎄", "No season alerts", "No product has a busy period in the next 8 weeks.")}</li>`;
  $("#seasonFoot").innerHTML = `<a href="#season" data-go="season">View all ${fmt(d.season_total)} season alerts →</a>`;

  // A, B, C
  const share = (k) => d.abc[k].share;
  $("#abcBar").innerHTML = ["A", "B", "C"].map((k) => `<i style="width:${share(k)}%;background:${{ A: "#4f46e5", B: "#0891b2", C: "#94a3b8" }[k]}"></i>`).join("");
  $("#abcLegend").innerHTML = ["A", "B", "C"].map((k) => `<span>${abcBadge(k)} ${fmt(d.abc[k].count)} products = ${fmt(share(k), 0)}% of sales</span>`).join("");
  $("#abcTop").innerHTML = d.abc_top.map((i) => `<li>${abcBadge("A")}<div class="grow"><span class="name">${esc(i.description)}</span><small>${esc(i.stock_code)} · ${i.risk === "LOW" ? "stock is fine" : "order first"}</small></div><span class="num">${money(i.forecast_revenue)}</span></li>`).join("");

  // Dead stock
  $("#deadSub").textContent = `No sale for ${d.dead.weeks}+ weeks. ${money(d.dead.stuck_cash)} is stuck on the shelf.`;
  $("#deadList").innerHTML = d.dead.top.length
    ? d.dead.top.map((i) => `<li><div class="grow"><span class="name">${esc(i.description)}</span><small>${esc(i.stock_code)} · no sale for ${i.weeks} weeks · ${fmt(i.current_stock)} in stock</small></div><span class="num">${money(i.stuck_cash)} <small>stuck</small></span></li>`).join("")
    : `<li>${emptyBlock("✅", "No dead stock", "Everything is selling.")}</li>`;
  $("#deadFoot").innerHTML = d.dead.count
    ? `<span class="badge MEDIUM">Idea</span> Sell them at ${d.dead.discount}% off to bring back about ${money(d.dead.cash_freed)}. <a href="#stock" data-go="stock" data-dead="1">View all ${fmt(d.dead.count)} →</a>` : "";

  // Chart 3: top demand vs stock
  makeChart("chCompare", {
    type: "bar",
    data: {
      labels: d.top_demand.map((r) => shorten(r.description, 16)),
      datasets: [
        { label: "Predicted demand (4 weeks)", data: d.top_demand.map((r) => r.next_4_weeks), backgroundColor: "#6366f1", borderRadius: 6 },
        { label: "Current stock", data: d.top_demand.map((r) => r.current_stock), backgroundColor: "#22d3ee", borderRadius: 6 },
      ],
    },
    options: { scales: { y: { beginAtZero: true } }, plugins: { legend: { position: "bottom" } } },
  });

  // List 3: recent checks
  $("#recentList").innerHTML = d.recent_checks.length
    ? d.recent_checks.map((r) => `<li><div class="grow"><span class="name">${esc(r.description)}</span><small>${esc(r.stock_code)} · stock ${fmt(r.current_stock)}</small></div>${badge(r.risk)}</li>`).join("")
    : `<li>${emptyBlock("🔍", "No checks yet", `Use <a href="#check" data-go="check">Check a Product</a> and it will show up here.`)}</li>`;
}

/** Real weekly sales (from the exported CSV) followed by the model's 4-week forecast. */
async function renderTrendChart(d) {
  const h = await loadHistory();
  const fLabels = d.weekly_totals.map((w) => w.week_starts);
  const fData = d.weekly_totals.map((w) => w.units);
  if (!h) {
    makeChart("chTrend", { type: "bar", data: { labels: fLabels.map(fmtDate), datasets: [{ label: "Forecast", data: fData, backgroundColor: "#4f46e5", borderRadius: 6 }] }, options: { plugins: { legend: { display: false } } } });
    return;
  }
  const pastWeeks = h.weeks.slice(-26);
  const past = h.total.slice(-26);
  const labels = [...pastWeeks, ...fLabels].map(fmtDate);
  const fSeries = Array(past.length - 1).fill(null).concat([past[past.length - 1]], fData);
  $("#trendSub").textContent = `Units sold per week for all products (last 26 weeks), and the model's next 4 weeks from ${fmtDate(fLabels[0])}`;
  makeChart("chTrend", {
    type: "line",
    data: {
      labels,
      datasets: [
        { label: "Units sold (real)", data: [...past, ...fLabels.map(() => null)], borderColor: "#0891b2", backgroundColor: "rgba(8,145,178,.14)", fill: true, tension: .3, pointRadius: 0, pointHoverRadius: 5 },
        { label: "Forecast", data: fSeries, borderColor: "#4f46e5", borderDash: [6, 5], pointRadius: 4, pointBackgroundColor: "#4f46e5", tension: .25 },
      ],
    },
    options: { interaction: { mode: "index", intersect: false }, plugins: { legend: { position: "bottom" } }, scales: { x: { ticks: { maxTicksLimit: 8 } }, y: { beginAtZero: true } } },
  });
}

pageHandlers.dashboard = renderDashboard;

/* ---------------------------------------------------------
   7. PAGE: CHECK A PRODUCT
   --------------------------------------------------------- */
let selectedProduct = null;
let checkFirstOpen = true;
let runCheckSearch;

function selectProduct(p) {
  selectedProduct = p;
  $("#selectedBox").className = "selected-product";
  $("#selectedBox").innerHTML = `<div><b>${esc(p.description)}</b><br><small style="color:var(--muted)">Stock code: ${esc(p.stock_code)}</small></div>
    <button class="btn btn-ghost btn-sm" type="button" id="clearSel">Change</button>`;
  $("#clearSel").onclick = () => {
    selectedProduct = null;
    $("#selectedBox").className = "notice info";
    $("#selectedBox").textContent = "No product selected yet.";
  };
  $("#stockInput").focus();
}

/** Jump to Check a Product with a product (and optionally its stock values) pre-filled. */
function openCheckWith(product, stock, lead) {
  showPage("check");
  selectProduct(product);
  if (stock !== undefined) $("#stockInput").value = stock;
  if (lead !== undefined) $("#leadInput").value = lead;
}

function initCheckPage() {
  runCheckSearch = bindProductSearch({
    input: $("#searchInput"), button: $("#searchBtn"), results: $("#searchResults"), onPick: selectProduct,
  });

  $("#predictForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("#predictBtn");
    const v = validateStockInputs($("#stockInput").value, $("#leadInput").value);
    $("#stockErr").textContent = v.errors.stock || ""; $("#leadErr").textContent = v.errors.lead || "";
    $("#stockInput").classList.toggle("invalid", !!v.errors.stock);
    $("#leadInput").classList.toggle("invalid", !!v.errors.lead);
    if (!selectedProduct) { toast("Please search for and select a product first.", "error"); return; }
    if (!v.ok) return;

    const item = { stock_code: selectedProduct.stock_code, description: selectedProduct.description, current_stock: v.values.stock, lead_time_days: v.values.lead };
    const out = $("#predictResult");
    setBusy(btn, true, "Predicting…");
    out.innerHTML = `<div class="card">${spinnerBlock("Asking the model…")}</div>`;
    try {
      const res = await analyze(item);
      if (!res.predict) throw res.error || new Error("No prediction returned.");
      renderPrediction(out, item, res);
    } catch (err) {
      const hint = err.kind === "not_found" ? " Pick a product from the search results." : "";
      out.innerHTML = `<div class="card">${noticeBlock("error", `<b>Prediction failed.</b> ${esc(errorMessage(err))}${hint}`)}</div>`;
    } finally { setBusy(btn, false); }
  });
}

/** Draws the prediction result card – every field comes from the real /predict (and /forecast) response. */
async function renderPrediction(container, item, res) {
  const p = res.predict, f = res.forecast;
  const days = p.days_of_stock_left === null ? "90+" : fmt(p.days_of_stock_left, 1);
  const msgType = { HIGH: "error", MEDIUM: "warn", LOW: "ok" }[p.stockout_risk] || "info";
  container.innerHTML = `
    <div class="card">
      <div class="result-top">
        <div><h3 style="font-size:20px">${esc(p.description)}</h3><span style="color:var(--muted)">Stock code ${esc(p.stock_code)}</span></div>
        <div style="text-align:right"><div style="font-size:12px;color:var(--muted);margin-bottom:4px">Stockout risk</div>${badge(p.stockout_risk).replace('class="badge', 'class="badge risk-big')}</div>
      </div>
      ${noticeBlock(msgType, `<b>${esc(p.message)}</b>`)}
      ${p.money_at_risk > 0
        ? `<div class="money-line"><b class="big">You can lose about ${money(p.money_at_risk)}</b><small>If it runs out before the refill arrives: about ${fmt(p.lost_units)} units at ${"£" + fmt(p.price, 2)} each.</small></div>`
        : `<div class="money-line ok"><b class="big">No sales lost expected</b><small>Your stock covers the ${fmt(p.lead_time_days)} days until the refill arrives.</small></div>`}
      ${p.dead_stock ? noticeBlock("warn", `<b>Dead stock:</b> no sale for ${fmt(p.weeks_since_sale)} weeks. About ${money(p.stuck_cash)} is stuck on the shelf. Idea: run a clearance sale (for example 20% off).`) : ""}
      <div class="kpis">
        <div class="kpi"><span>Sales class</span><b>${esc(p.abc_class)}: ${{ A: "Top seller", B: "Middle", C: "Slow seller" }[p.abc_class]}</b></div>
        <div class="kpi"><span>Predicted demand – next week</span><b>${fmt(p.predicted_demand_next_week, 1)}</b></div>
        <div class="kpi"><span>Predicted demand – next 4 weeks</span><b>${fmt(p.predicted_demand_next_4_weeks, 1)}</b></div>
        <div class="kpi"><span>Days of stock left</span><b>${days}</b></div>
        <div class="kpi"><span>Suggested reorder quantity</span><b>${p.suggested_reorder_quantity > 0 ? fmt(p.suggested_reorder_quantity) : "None needed"}</b></div>
        <div class="kpi"><span>Current stock</span><b>${fmt(p.current_stock)}</b></div>
        <div class="kpi"><span>Supplier lead time</span><b>${fmt(p.lead_time_days)} days</b></div>
        ${f && f.order_by_date ? `<div class="kpi"><span>Order by</span><b>${fmtDate(f.order_by_date)}</b></div>` : ""}
      </div>
      ${p.shop_insights && p.shop_insights.length ? `<h4 style="margin-top:6px">Things to know about this product</h4><ul class="insights">${p.shop_insights.map((s) => `<li>${esc(s)}</li>`).join("")}</ul>` : ""}
      <div style="margin-top:16px;display:flex;gap:10px;flex-wrap:wrap">
        <button class="btn btn-primary" id="saveToStock">＋ Save this stock to My Stock</button>
      </div>
    </div>
    <div class="card" style="margin-top:18px">
      <h3>Sales history and forecast</h3>
      <p class="sub" id="histSub">Past weekly sales (from Online Retail.csv) and the model's 4-week forecast.</p>
      <div class="chart-box tall"><canvas id="chHistory"></canvas></div>
    </div>`;

  $("#saveToStock").onclick = async () => {
    const btn = $("#saveToStock");
    setBusy(btn, true, "Saving…");
    try {
      await api.saveStock({ stock_code: item.stock_code, current_stock: item.current_stock, lead_time_days: item.lead_time_days });
      toast("Saved. This product is updated in My Stock.", "ok");
    } catch (err) { toast(errorMessage(err), "error"); }
    finally { setBusy(btn, false); }
  };
  container.scrollIntoView({ behavior: "smooth", block: "start" });

  // Sales history (real, from the exported CSV) + forecast (real, from /forecast)
  const hist = await loadHistory();
  const past = hist && hist.products[p.stock_code] ? hist.products[p.stock_code].slice(-26) : null;
  const pastLabels = past ? hist.weeks.slice(-26) : [];
  if (!past && !f) { setChartMessage("chHistory", "No history or forecast available for this product."); return; }
  const fLabels = f ? f.weekly_forecast.map((w) => w.week_starts) : [];
  const labels = [...pastLabels, ...fLabels].map(fmtDate);
  const pad = pastLabels.length;
  const datasets = [];
  if (past) datasets.push({ label: "Actual units sold", data: [...past, ...fLabels.map(() => null)], borderColor: "#0891b2", backgroundColor: "rgba(8,145,178,.12)", fill: true, tension: .25, pointRadius: 2 });
  if (f) {
    const fData = Array(pad).fill(null).concat(f.weekly_forecast.map((w) => w.predicted_demand));
    if (past) fData[pad - 1] = past[past.length - 1]; // connect the two lines
    datasets.push({ label: "Forecast (next 4 weeks)", data: fData, borderColor: "#4f46e5", borderDash: [6, 5], pointRadius: 4, pointBackgroundColor: "#4f46e5", tension: .25 });
  }
  if (!past) $("#histSub").textContent = "No past sales found for this product in the dataset – showing the forecast only.";
  makeChart("chHistory", { type: "line", data: { labels, datasets }, options: { interaction: { mode: "index", intersect: false }, plugins: { legend: { position: "bottom" } }, scales: { x: { ticks: { maxTicksLimit: 10 } }, y: { beginAtZero: true, title: { display: true, text: "Units per week" } } } } });
}

pageHandlers.check = () => {
  if (checkFirstOpen) { checkFirstOpen = false; runCheckSearch(); } // show best sellers initially
};

/* ---------------------------------------------------------
   8. PAGE: MY STOCK  (search, filter, sort and pages are done by the server)
   --------------------------------------------------------- */
const stockView = { page: 1, pageSize: 20, q: "", risk: "ALL", abc: "ALL", dead: 0, sort: "risk", dir: "asc", items: [], token: 0 };

function stockRow(i) {
  const reorder = i.reorder_quantity > 0 ? `<b>Order ${fmt(i.reorder_quantity)} units</b>` : `<span style="color:var(--low)">No order needed</span>`;
  const dead = i.dead_stock ? ` · <b style="color:var(--medium)">dead stock, ${money(i.stuck_cash)} stuck</b>` : "";
  return `<tr>
    <td><code>${esc(i.stock_code)}</code></td>
    <td class="wrap">${esc(i.description)}<br><small style="color:var(--muted)">Refill: ${i.lead_time_days} days ${i.is_sample ? "· sample" : "· yours"}${dead}</small></td>
    <td>${abcBadge(i.abc_class)}</td>
    <td>${fmt(i.current_stock)}</td><td>${fmt(i.next_4_weeks, 1)}</td><td>${badge(i.risk)}</td>
    <td>${i.money_at_risk > 0 ? `<b style="color:var(--high)">${money(i.money_at_risk)}</b>` : "—"}</td><td>${reorder}</td>
    <td><div class="actions">
      <button class="btn btn-ghost btn-sm" data-act="details" data-code="${esc(i.stock_code)}">Details</button>
      <button class="btn btn-ghost btn-sm" data-act="edit" data-code="${esc(i.stock_code)}">Edit</button>
    </div></td></tr>`;
}

async function loadStock() {
  const box = $("#stockTable");
  const mine = ++stockView.token;
  box.innerHTML = spinnerBlock("Loading your stock…");
  try {
    const r = await api.stock({ page: stockView.page, page_size: stockView.pageSize, q: stockView.q, risk: stockView.risk, sort: stockView.sort, direction: stockView.dir, abc: stockView.abc, dead: stockView.dead });
    if (mine !== stockView.token) return;
    stockView.items = r.items; stockView.page = r.page;
    $("#sampleNote").hidden = !r.items.some((i) => i.is_sample);
    if (!r.items.length) {
      box.innerHTML = emptyBlock("🔎", "No products match", "Try clearing the search or the risk filter.");
      $("#stockPager").innerHTML = "";
      return;
    }
    const th = (key, label) => `<th class="sortable" data-sort="${key}">${label}${stockView.sort === key ? (stockView.dir === "asc" ? " ▲" : " ▼") : ""}</th>`;
    box.innerHTML = `<div class="table-wrap"><table>
      <thead><tr>${th("code", "Code")}${th("name", "Product")}${th("class", "Class")}${th("stock", "Current stock")}${th("demand", "Predicted demand (4 wks)")}${th("risk", "Risk")}${th("money", "Money at risk")}${th("reorder", "Reorder recommendation")}<th>Actions</th></tr></thead>
      <tbody>${r.items.map(stockRow).join("")}</tbody></table></div>`;
    const from = (r.page - 1) * stockView.pageSize + 1, to = from + r.items.length - 1;
    $("#stockPager").innerHTML = `<span>Showing ${fmt(from)}–${fmt(to)} of ${fmt(r.total)} products</span>
      <div class="btns"><button class="btn btn-ghost btn-sm" data-page="prev" ${r.page <= 1 ? "disabled" : ""}>← Previous</button>
      <span>Page ${r.page} of ${r.pages}</span>
      <button class="btn btn-ghost btn-sm" data-page="next" ${r.page >= r.pages ? "disabled" : ""}>Next →</button></div>`;
  } catch (err) {
    if (mine !== stockView.token) return;
    box.innerHTML = noticeBlock("error", `<b>Could not load My Stock.</b> ${esc(errorMessage(err))}`);
    $("#stockPager").innerHTML = "";
  }
}

function openEditModal(code) {
  const item = stockView.items.find((i) => i.stock_code === code);
  if (!item) return;
  const m = openModal(`
    <h3>Edit stock details</h3><p>${esc(item.description)} (${esc(item.stock_code)})</p>
    <div class="field"><label>Current stock (units)</label><input id="eStock" type="number" min="0" value="${item.current_stock}" /><div class="field-error" id="eStockErr"></div></div>
    <div class="field"><label>Supplier lead time (days)</label><input id="eLead" type="number" min="1" max="90" value="${item.lead_time_days}" /><div class="field-error" id="eLeadErr"></div></div>
    <div class="modal-actions"><button class="btn btn-ghost" data-act="no">Cancel</button><button class="btn btn-primary" data-act="save">Save changes</button></div>`);
  m.addEventListener("click", async (e) => {
    const act = e.target.dataset && e.target.dataset.act;
    if (act === "no") closeModal();
    if (act === "save") {
      const v = validateStockInputs($("#eStock").value, $("#eLead").value);
      $("#eStockErr").textContent = v.errors.stock || ""; $("#eLeadErr").textContent = v.errors.lead || "";
      if (!v.ok) return;
      try {
        await api.saveStock({ stock_code: code, current_stock: v.values.stock, lead_time_days: v.values.lead });
        closeModal(); toast("Stock details updated.", "ok"); loadStock();
      } catch (err) { toast(errorMessage(err), "error"); }
    }
  });
}

function initStockPage() {
  let timer;
  $("#stockSearch").addEventListener("input", (e) => { clearTimeout(timer); timer = setTimeout(() => { stockView.q = e.target.value; stockView.page = 1; loadStock(); }, 350); });
  $("#stockFilter").addEventListener("change", (e) => { stockView.risk = e.target.value; stockView.page = 1; loadStock(); });
  $("#stockClass").addEventListener("change", (e) => { stockView.abc = e.target.value; stockView.page = 1; loadStock(); });
  $("#stockDead").addEventListener("change", (e) => { stockView.dead = Number(e.target.value); stockView.page = 1; loadStock(); });
  $("#addStockBtn").addEventListener("click", () => showPage("check"));
  $("#resetStock").addEventListener("click", async () => {
    const yes = await confirmDialog({ title: "Reset sample stock?", message: "All stock numbers go back to the sample values. Your own changes will be lost.", confirmText: "Reset", danger: true });
    if (!yes) return;
    try { await api.resetStock(); toast("Sample stock restored.", "ok"); stockView.page = 1; loadStock(); }
    catch (err) { toast(errorMessage(err), "error"); }
  });
  $("#stockPager").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-page]"); if (!b) return;
    stockView.page += b.dataset.page === "next" ? 1 : -1; loadStock();
  });
  $("#stockTable").addEventListener("click", (e) => {
    const sortTh = e.target.closest("[data-sort]");
    if (sortTh) {
      const key = sortTh.dataset.sort;
      stockView.dir = stockView.sort === key && stockView.dir === "asc" ? "desc" : "asc";
      stockView.sort = key; stockView.page = 1; loadStock(); return;
    }
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    const item = stockView.items.find((i) => i.stock_code === btn.dataset.code);
    if (!item) return;
    if (btn.dataset.act === "details") openCheckWith({ stock_code: item.stock_code, description: item.description }, item.current_stock, item.lead_time_days);
    if (btn.dataset.act === "edit") openEditModal(item.stock_code);
  });
}
pageHandlers.stock = () => loadStock();

/* ---------------------------------------------------------
   9. PAGE: SEASON ALERTS
   --------------------------------------------------------- */
const seasonState = { offset: 0, limit: 9, total: 0 };

/** One forecast card. `showRisk` is false when we don't know the stock. */
function seasonCard(f, { showRisk }) {
  const s = f.season || {};
  const msgClass = !s.seasonal ? "none" : /^Season alert/.test(s.message || "") ? "alert" : "";
  return `<div class="card season-card">
    <div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start">
      <div><h4>${esc(f.description)}</h4><span class="code">${esc(f.stock_code)}</span></div>
      ${showRisk ? badge(f.stockout_risk) : ""}
    </div>
    <div class="week-pills">${f.weekly_forecast.map((w) => `<div>Week ${w.week}<b>${fmt(w.predicted_demand)}</b>${fmtDate(w.week_starts)}</div>`).join("")}</div>
    <div style="font-size:13px;color:var(--muted)">4-week total: <b style="color:var(--text)">${fmt(f.total_demand_4_weeks)}</b> units</div>
    <div class="season-msg ${msgClass}">${esc(s.message || "No season information.")}${s.seasonal && s.usual_peak_start ? `<br><small>Usual peak start: ${fmtDate(s.usual_peak_start)}</small>` : ""}</div>
    ${showRisk ? `<div style="margin-top:8px;font-size:13.5px"><b>Reminder:</b> ${esc(f.reminder)}${f.order_by_date ? `<br><small style="color:var(--muted)">Order by ${fmtDate(f.order_by_date)} · Suggested reorder: ${f.suggested_reorder_quantity > 0 ? fmt(f.suggested_reorder_quantity) + " units" : "none"}</small>` : ""}</div>` : ""}
  </div>`;
}

function noteForecastStart(f) {
  const el = $("#seasonDate");
  el.hidden = false;
  el.innerHTML = `Forecasts start on <b>${fmtDate(f.forecast_start)}</b>, the week after the last sales date in the dataset. With live shop data they would start from today.`;
}

async function loadSeason(reset) {
  const list = $("#seasonList"), more = $("#seasonMoreBox");
  if (reset) { seasonState.offset = 0; list.innerHTML = `<div class="card" style="grid-column:1/-1">${spinnerBlock("Loading season alerts…")}</div>`; more.innerHTML = ""; }
  try {
    const r = await api.seasonAlerts(seasonState.limit, seasonState.offset);
    seasonState.total = r.total;
    if (reset) list.innerHTML = "";
    if (!r.items.length && reset) { list.innerHTML = `<div class="card" style="grid-column:1/-1">${emptyBlock("🎄", "No season alerts", "No product has a busy period in the next 8 weeks.")}</div>`; return; }
    list.insertAdjacentHTML("beforeend", r.items.map((f) => seasonCard(f, { showRisk: true })).join(""));
    if (r.items[0]) noteForecastStart(r.items[0]);
    seasonState.offset += r.items.length;
    $("#seasonTitle").textContent = `Busy season coming (${fmt(r.total)} products)`;
    more.innerHTML = seasonState.offset < r.total ? `<button class="btn btn-ghost" id="seasonMore">Show more (${fmt(r.total - seasonState.offset)} left)</button>` : "";
  } catch (err) {
    list.innerHTML = `<div class="card" style="grid-column:1/-1">${noticeBlock("error", `<b>Could not load season alerts.</b> ${esc(errorMessage(err))}`)}</div>`;
  }
}

function initSeasonPage() {
  $("#seasonMoreBox").addEventListener("click", (e) => { if (e.target.closest("#seasonMore")) loadSeason(false); });
  bindProductSearch({
    input: $("#seasonSearch"), button: $("#seasonSearchBtn"), results: $("#seasonResults"),
    onPick: async (p) => {
      const box = $("#seasonResults");
      box.innerHTML = spinnerBlock("Loading forecast…");
      try {
        const f = await api.forecast({ stock_code: p.stock_code, current_stock: 0, lead_time_days: 7 });
        box.innerHTML = `<div style="margin-top:14px">${seasonCard(f, { showRisk: false })}</div>
          <p style="font-size:12.5px;color:var(--muted);margin-top:8px">Risk is not shown here. Use “Check a Product” with your stock for a risk assessment.</p>`;
        noteForecastStart(f);
      } catch (err) { box.innerHTML = noticeBlock("error", `<b>Could not load forecast.</b> ${esc(errorMessage(err))}`); }
    },
  });
}
pageHandlers.season = () => loadSeason(true);

/* ---------------------------------------------------------
   10. START-UP
   --------------------------------------------------------- */
document.addEventListener("DOMContentLoaded", () => {
  // sidebar navigation
  $("#nav").addEventListener("click", (e) => { const b = e.target.closest("button[data-page]"); if (b) showPage(b.dataset.page); });
  $("#menuBtn").addEventListener("click", () => $("#sidebar").classList.toggle("open"));
  $(".main").addEventListener("click", () => $("#sidebar").classList.remove("open"));

  // links inside generated content ( data-go / data-details )
  document.addEventListener("click", (e) => {
    const go = e.target.closest("[data-go]");
    if (go) {
      e.preventDefault();
      if (go.dataset.go === "stock") {
        stockView.risk = go.dataset.filter || "ALL"; stockView.abc = go.dataset.abc || "ALL"; stockView.dead = Number(go.dataset.dead || 0); stockView.page = 1;
        $("#stockFilter").value = stockView.risk; $("#stockClass").value = stockView.abc; $("#stockDead").value = String(stockView.dead);
      }
      showPage(go.dataset.go); return;
    }
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });

  initCheckPage(); initStockPage(); initSeasonPage();
  checkApi(); setInterval(checkApi, 30000);
  showPage((location.hash || "#dashboard").slice(1));
});
