import { COL, cachedGetDocs } from '../firebase-config.js';
import {
  collection, query, where, Timestamp,
} from 'https://www.gstatic.com/firebasejs/9.20.0/firebase-firestore.js';
import { fmtINR } from '../analytics.js';

function todayLocalISO() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function dayBoundsFromISO(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const start = new Date(y, m - 1, d, 0, 0, 0, 0);
  const end   = new Date(y, m - 1, d + 1, 0, 0, 0, 0);
  return { start, end };
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// Like fmtINR but preserves 2 decimal places so qty × payable_price reconciles
// exactly with the Payable total — fmtINR rounds and users were seeing mismatches.
function fmtINR2(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return '₹0.00';
  return '₹' + num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Resolve <folder>/data.json dynamically from the order's restaurant_id.
// Same candidate-chain approach as the ETA loader in orders.js:
//   1. Explicit override for legacy folders whose name doesn't match the prefix.
//   2. restaurant_id as-is  (e.g. "TCD", "MCH", "A1", "Unique").
//   3. restaurant_id.toLowerCase() (onboarding-tool convention).
// New restaurants onboarded via the tool work with zero code change here.
const _restaurantIdToFolder = {
  ANVISHA: 'Anvisha-Kitchen',
  'BISWAL-BAKERY': 'Biswal',
  'HELLO-PIZZA': 'Hello-Pizza',
};

const vendorPriceCache = new Map();

async function _fetchVendorMap(folder) {
  const res = await fetch(`../../${folder}/data.json?v=${Date.now()}`);
  if (!res.ok) throw new Error(`data.json ${res.status}`);
  const data = await res.json();
  const map = new Map();
  (data.menu || []).forEach(cat => (cat.subcategories || []).forEach(sc => (sc.dishes || []).forEach(d => {
    if (d && d.name) {
      const vp = Number(d.vendor_price);
      map.set(String(d.name).trim(), Number.isFinite(vp) ? vp : 0);
    }
  })));
  return map;
}

async function getVendorPriceMap(restaurantId) {
  if (!restaurantId) return new Map();
  if (vendorPriceCache.has(restaurantId)) return vendorPriceCache.get(restaurantId);
  const candidates = [];
  if (_restaurantIdToFolder[restaurantId]) candidates.push(_restaurantIdToFolder[restaurantId]);
  candidates.push(restaurantId);
  if (restaurantId.toLowerCase() !== restaurantId) candidates.push(restaurantId.toLowerCase());
  for (const folder of candidates) {
    try {
      const map = await _fetchVendorMap(folder);
      vendorPriceCache.set(restaurantId, map);
      return map;
    } catch {
      // 404 is normal for non-matching candidates — try the next one
    }
  }
  console.warn(`[report] vendor_price unavailable for ${restaurantId} (tried: ${candidates.join(', ')})`);
  const empty = new Map();
  vendorPriceCache.set(restaurantId, empty);
  return empty;
}

// Grocery vendor-price lookup — single flat products.json keyed by product id.
// Cached for the lifetime of the admin tab; cache-busted via ?v= on each cold
// fetch so edits to the JSON show up without a full refresh.
let _groceryVendorMap = null;
async function getGroceryVendorPriceMap() {
  if (_groceryVendorMap) return _groceryVendorMap;
  const map = new Map();
  try {
    const res = await fetch(`../../bankibites-grocerries/data/products.json?v=${Date.now()}`);
    if (!res.ok) throw new Error(`products.json ${res.status}`);
    const data = await res.json();
    (function walk(x) {
      if (Array.isArray(x)) { x.forEach(walk); return; }
      if (x && typeof x === 'object') {
        if (x.id != null && 'vendor_price' in x) {
          const vp = Number(x.vendor_price);
          map.set(String(x.id), Number.isFinite(vp) ? vp : 0);
        }
        for (const k in x) walk(x[k]);
      }
    })(data);
  } catch (e) {
    console.warn('[report] grocery vendor_price map unavailable:', e.message || e);
  }
  _groceryVendorMap = map;
  return map;
}

export async function renderReport(root, db) {
  root.innerHTML = `
    <div class="report-tab">
      <div class="rpt-toolbar report-controls" role="toolbar" aria-label="Report controls">
        <div class="rpt-field">
          <label for="reportDate"><i class="far fa-calendar-alt"></i> Date</label>
          <input type="date" id="reportDate" class="form-control" value="${todayLocalISO()}" max="${todayLocalISO()}">
        </div>
        <div class="rpt-actions">
          <button id="reportRun"   class="btn btn-primary rpt-btn"><i class="fas fa-bolt"></i><span>Generate</span></button>
          <button id="reportPrint" class="btn btn-outline-secondary rpt-btn" disabled><i class="fas fa-print"></i><span>Print</span></button>
          <button id="reportExcel" class="btn btn-outline-success rpt-btn"   disabled><i class="fas fa-file-excel"></i><span>Excel</span></button>
        </div>
      </div>

      <div id="reportOutput" class="report-output">
        <div class="rpt-empty">
          <div class="rpt-empty-icon"><i class="fas fa-clipboard-list"></i></div>
          <h3>Ready when you are</h3>
          <p>Pick a date above and hit <strong>Generate</strong> to build the day's report.</p>
        </div>
      </div>
    </div>
    <style>
      .report-tab {
        color: var(--text);
        --rpt-radius: 14px;
        --rpt-shadow: 0 1px 2px rgba(15,23,42,0.04), 0 4px 12px rgba(15,23,42,0.06);
      }
      @media (prefers-color-scheme: dark) {
        .report-tab { --rpt-shadow: 0 1px 2px rgba(0,0,0,0.4), 0 4px 14px rgba(0,0,0,0.35); }
      }

      /* Hero */
      .report-tab .rpt-hero {
        border-radius: var(--rpt-radius);
        padding: 20px 22px;
        margin-bottom: 14px;
        background:
          radial-gradient(1200px 300px at -10% -50%, rgba(255,255,255,0.18), transparent 60%),
          radial-gradient(600px 200px at 110% 150%, rgba(255,255,255,0.12), transparent 60%),
          linear-gradient(135deg, var(--brand, #4f46e5) 0%, #7c3aed 60%, #db2777 100%);
        color: #fff;
        box-shadow: var(--rpt-shadow);
      }
      .report-tab .rpt-hero-title { display: flex; align-items: center; gap: 14px; }
      .report-tab .rpt-hero-icon {
        width: 48px; height: 48px; border-radius: 12px;
        background: rgba(255,255,255,0.18);
        backdrop-filter: blur(4px);
        display: flex; align-items: center; justify-content: center;
        font-size: 1.5rem;
        box-shadow: inset 0 0 0 1px rgba(255,255,255,0.25);
        flex-shrink: 0;
      }
      .report-tab .rpt-hero h2 { margin: 0; color: #fff; font-size: 1.4rem; font-weight: 800; letter-spacing: -0.01em; }
      .report-tab .rpt-hero-sub { margin: 2px 0 0; opacity: 0.88; font-size: 0.9rem; }

      /* Toolbar */
      .report-tab .rpt-toolbar {
        position: sticky; top: 0; z-index: 5;
        display: flex; align-items: flex-end; flex-wrap: wrap; gap: 12px;
        padding: 12px; margin-bottom: 14px;
        background: var(--surface);
        border: 1px solid var(--border-soft);
        border-radius: var(--rpt-radius);
        box-shadow: var(--rpt-shadow);
      }
      .report-tab .rpt-field { display: flex; flex-direction: column; gap: 4px; min-width: 180px; flex: 1 1 180px; }
      .report-tab .rpt-field label {
        margin: 0; font-size: 0.75rem; font-weight: 700;
        text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted);
      }
      .report-tab .rpt-field label i { margin-right: 4px; color: var(--brand); }
      .report-tab .rpt-field input[type="date"] {
        height: 42px; border-radius: 10px; border: 1px solid var(--border);
        background: var(--surface); color: var(--text); padding: 0 12px;
      }
      .report-tab .rpt-field input[type="date"]:focus {
        outline: none; border-color: var(--brand); box-shadow: 0 0 0 3px rgba(79,70,229,0.15);
      }
      .report-tab .rpt-actions { display: flex; gap: 8px; flex-wrap: wrap; flex: 1 1 auto; justify-content: flex-end; }
      .report-tab .rpt-btn {
        height: 42px; border-radius: 10px; font-weight: 600;
        display: inline-flex; align-items: center; gap: 8px; padding: 0 16px;
        transition: transform 0.08s ease, box-shadow 0.12s ease;
      }
      .report-tab .rpt-btn:not(:disabled):hover { transform: translateY(-1px); box-shadow: 0 4px 10px rgba(15,23,42,0.1); }
      .report-tab .rpt-btn:disabled { opacity: 0.55; cursor: not-allowed; }
      .report-tab .rpt-btn i { font-size: 0.95rem; }

      /* Empty & error states */
      .report-tab .rpt-empty {
        text-align: center; padding: 40px 20px;
        background: var(--surface); border: 1px dashed var(--border);
        border-radius: var(--rpt-radius); color: var(--muted);
      }
      .report-tab .rpt-empty-icon {
        width: 64px; height: 64px; border-radius: 50%; margin: 0 auto 12px;
        background: var(--surface-2); color: var(--brand);
        display: flex; align-items: center; justify-content: center;
        font-size: 1.8rem;
      }
      .report-tab .rpt-empty h3 { margin: 0 0 4px; color: var(--text-strong); font-size: 1.1rem; }
      .report-tab .rpt-empty p { margin: 0; font-size: 0.92rem; }

      /* KPI grid */
      .report-tab .rpt-kpis {
        display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
        gap: 12px; margin-bottom: 16px;
      }
      .report-tab .rpt-kpi {
        position: relative; overflow: hidden;
        background: var(--surface); border: 1px solid var(--border-soft);
        border-radius: var(--rpt-radius); padding: 14px 16px;
        box-shadow: var(--rpt-shadow);
        display: flex; flex-direction: column; gap: 4px;
      }
      .report-tab .rpt-kpi::before {
        content: ""; position: absolute; left: 0; top: 0; bottom: 0; width: 4px;
        background: linear-gradient(180deg, var(--brand), #7c3aed);
      }
      .report-tab .rpt-kpi.is-money::before { background: linear-gradient(180deg, #10b981, #059669); }
      .report-tab .rpt-kpi.is-cost::before  { background: linear-gradient(180deg, #f59e0b, #d97706); }
      .report-tab .rpt-kpi.is-net::before   { background: linear-gradient(180deg, #06b6d4, #0891b2); }
      .report-tab .rpt-kpi.is-warn::before  { background: linear-gradient(180deg, #ef4444, #b91c1c); }
      .report-tab .rpt-kpi-head {
        display: flex; align-items: center; gap: 8px;
        color: var(--muted); font-size: 0.72rem;
        text-transform: uppercase; letter-spacing: 0.06em; font-weight: 700;
      }
      .report-tab .rpt-kpi-head i { font-size: 0.85rem; opacity: 0.7; }
      .report-tab .rpt-kpi-val {
        font-size: 1.35rem; font-weight: 800; color: var(--text-strong);
        letter-spacing: -0.01em; line-height: 1.15;
      }
      .report-tab .rpt-kpi-val small { font-size: 0.75rem; font-weight: 500; color: var(--muted); margin-left: 4px; }

      /* Restaurant cards */
      .report-tab .rpt-cards { display: grid; gap: 14px; }
      .report-tab .report-card {
        border: 1px solid var(--border-soft);
        border-radius: var(--rpt-radius);
        padding: 0;
        background: var(--surface);
        color: var(--text);
        box-shadow: var(--rpt-shadow);
        transition: border-color 0.15s ease, transform 0.12s ease;
        overflow: hidden;
      }
      .report-tab .report-card[open] { border-color: var(--brand); }
      .report-tab .report-card > summary {
        cursor: pointer; list-style: none;
        display: flex; align-items: center; justify-content: space-between;
        gap: 12px; flex-wrap: wrap;
        padding: 14px 16px;
        font-weight: 700;
        color: var(--text-strong);
        background: linear-gradient(180deg, var(--surface), var(--surface-2));
      }
      .report-tab .report-card > summary::-webkit-details-marker { display: none; }
      .report-tab .report-card > summary::after {
        content: "\\f078"; font-family: "Font Awesome 6 Free"; font-weight: 900;
        color: var(--muted); font-size: 0.75rem;
        transition: transform 0.2s ease; margin-left: auto;
      }
      .report-tab .report-card[open] > summary::after { transform: rotate(180deg); }
      .report-tab .rest-name {
        display: flex; align-items: center; gap: 10px;
        font-size: 1.05rem; color: var(--text-strong);
        min-width: 0; flex: 1 1 auto;
      }
      .report-tab .rest-name .rest-avatar {
        width: 36px; height: 36px; border-radius: 10px;
        background: linear-gradient(135deg, var(--brand), #7c3aed);
        color: #fff; display: flex; align-items: center; justify-content: center;
        font-size: 0.95rem; flex-shrink: 0;
        box-shadow: 0 2px 6px rgba(79,70,229,0.25);
      }
      .report-tab .rest-name .rest-label {
        display: flex; flex-direction: column; min-width: 0;
      }
      .report-tab .rest-name .rest-label b {
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .report-tab .rest-meta {
        font-weight: 500; font-size: 0.8rem; color: var(--muted);
      }
      .report-tab .rest-delivery {
        display: inline-flex; align-items: center; gap: 6px;
        padding: 6px 12px; border-radius: 999px;
        background: linear-gradient(135deg, rgba(245,158,11,0.15), rgba(217,119,6,0.15));
        color: #d97706; font-weight: 800; font-size: 0.9rem;
        border: 1px solid rgba(245,158,11,0.35);
        white-space: nowrap;
      }
      @media (prefers-color-scheme: dark) {
        .report-tab .rest-delivery { color: #fbbf24; }
      }
      .report-tab .rpt-card-body { padding: 4px 16px 16px; }
      .report-tab table.items-tbl {
        width: 100%; margin-top: 8px; border-collapse: separate; border-spacing: 0;
        color: var(--text); border-radius: 10px; overflow: hidden;
        border: 1px solid var(--border-soft);
      }
      .report-tab table.items-tbl th {
        padding: 10px 12px; text-align: left;
        color: var(--muted); font-weight: 700; font-size: 0.72rem;
        text-transform: uppercase; letter-spacing: 0.06em;
        background: var(--surface-2);
        border-bottom: 1px solid var(--border);
      }
      .report-tab table.items-tbl td {
        padding: 10px 12px; text-align: left; color: var(--text);
        border-bottom: 1px solid var(--border-soft); font-size: 0.92rem;
      }
      .report-tab table.items-tbl tbody tr:last-child td { border-bottom: none; }
      .report-tab table.items-tbl tbody tr:hover td { background: var(--surface-2); }
      .report-tab table.items-tbl th:last-child,
      .report-tab table.items-tbl td:last-child,
      .report-tab table.items-tbl th:nth-last-child(2),
      .report-tab table.items-tbl td:nth-last-child(2) { text-align: right; font-variant-numeric: tabular-nums; }
      .report-tab table.items-tbl td:last-child { font-weight: 700; color: var(--text-strong); }
      .report-tab table.items-tbl tfoot th {
        padding: 10px 12px; text-align: left;
        background: var(--surface-2);
        color: var(--text-strong); font-weight: 800;
        border-top: 1px solid var(--border);
        font-size: 0.85rem;
      }
      .report-tab table.items-tbl tfoot th:last-child { text-align: right; font-variant-numeric: tabular-nums; }

      .report-tab .rest-footer {
        margin-top: 12px; padding-top: 12px;
        border-top: 1px dashed var(--border);
        display: grid; gap: 8px;
        grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
        font-size: 0.85rem; color: var(--muted);
      }
      .report-tab .rest-footer .foot-cell {
        display: flex; flex-direction: column; gap: 2px;
      }
      .report-tab .rest-footer .foot-lbl {
        font-size: 0.7rem; text-transform: uppercase; letter-spacing: 0.05em;
        color: var(--muted); font-weight: 700;
      }
      .report-tab .rest-footer .foot-val {
        font-weight: 800; color: var(--text-strong); font-size: 1rem;
        font-variant-numeric: tabular-nums;
      }

      /* Mobile */
      @media (max-width: 640px) {
        .report-tab .rpt-hero { padding: 16px; border-radius: 12px; }
        .report-tab .rpt-hero h2 { font-size: 1.2rem; }
        .report-tab .rpt-hero-icon { width: 42px; height: 42px; font-size: 1.25rem; }
        .report-tab .rpt-toolbar { padding: 10px; gap: 10px; }
        .report-tab .rpt-actions { justify-content: stretch; }
        .report-tab .rpt-actions .rpt-btn { flex: 1 1 calc(50% - 4px); justify-content: center; padding: 0 10px; }
        .report-tab .rpt-actions #reportRun { flex-basis: 100%; }
        .report-tab .rpt-kpi-val { font-size: 1.15rem; }
        .report-tab .report-card > summary { padding: 12px; }
        .report-tab .rest-delivery { font-size: 0.82rem; padding: 5px 10px; }
        .report-tab .rpt-card-body { padding: 4px 12px 12px; }
      }
      @media (max-width: 380px) {
        .report-tab .rpt-actions .rpt-btn span { display: none; }
        .report-tab .rpt-actions .rpt-btn { padding: 0; flex-basis: calc(33.33% - 6px); }
      }

      /* Print */
      @media print {
        body * { visibility: hidden !important; }
        #tab-report, #tab-report * { visibility: visible !important; }
        #tab-report { position: absolute; left: 0; top: 0; width: 100%; }
        .report-controls, .tabbar, .topbar, .admin-footer, .report-card > summary::after { display: none !important; }
        .report-tab .rpt-hero {
          background: #4f46e5 !important;
          -webkit-print-color-adjust: exact; print-color-adjust: exact;
        }
        .report-tab .rpt-kpi, .report-tab .report-card,
        .report-tab table.items-tbl th, .report-tab .rest-footer {
          -webkit-print-color-adjust: exact; print-color-adjust: exact;
        }
        .report-tab .rpt-kpi::before,
        .report-tab .rest-name .rest-avatar,
        .report-tab .rest-delivery {
          -webkit-print-color-adjust: exact; print-color-adjust: exact;
        }
        .report-tab .report-card { break-inside: avoid; page-break-inside: avoid; box-shadow: none !important; border-color: #999 !important; }
        .report-tab .rpt-kpi { box-shadow: none !important; }
        .report-tab .report-card[open] > summary::after { display: none; }
      }
    </style>
  `;

  const dateInput = root.querySelector('#reportDate');
  const runBtn    = root.querySelector('#reportRun');
  const printBtn  = root.querySelector('#reportPrint');
  const excelBtn  = root.querySelector('#reportExcel');
  const out       = root.querySelector('#reportOutput');

  let lastReport = null;

  runBtn.addEventListener('click', async () => {
    const canReportGrocery = window.__bbAdminRole !== 'manager';
    const pick = await Swal.fire({
      title: 'Generate Report',
      html: `
        <div style="text-align:left;display:flex;flex-direction:column;gap:10px;">
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
            <input type="radio" name="bbReportType" value="food" checked>
            <span><strong>Food Orders</strong><br><small style="color:#64748b;">Delivered orders for the selected date</small></span>
          </label>
          ${canReportGrocery ? `<label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
            <input type="radio" name="bbReportType" value="grocery">
            <span><strong>Grocery Orders</strong><br><small style="color:#64748b;">All orders in <code>order_confirmed</code> or <code>assigned</code> state</small></span>
          </label>` : ''}
        </div>`,
      showCancelButton: true,
      confirmButtonText: 'Generate',
      focusConfirm: false,
      preConfirm: () => document.querySelector('input[name="bbReportType"]:checked')?.value || 'food',
    });
    if (!pick.isConfirmed) return;
    if (pick.value === 'grocery') {
      lastReport = await generateGroceryReport(db, out, printBtn, excelBtn);
    } else {
      lastReport = await generate(db, dateInput.value, out, printBtn, excelBtn);
    }
  });
  printBtn.addEventListener('click', () => window.print());
  excelBtn.addEventListener('click', () => {
    if (!lastReport) return;
    if (lastReport.kind === 'grocery') exportGroceryExcel(lastReport);
    else exportExcel(lastReport);
  });
}

async function generate(db, iso, out, printBtn, excelBtn) {
  if (!iso) {
    out.innerHTML = `<p class="text-danger" style="margin:16px 0;">Please pick a date.</p>`;
    printBtn.disabled = true;
    excelBtn.disabled = true;
    return null;
  }
  window.bbBusy?.('Building daily report…');
  try {
    const { start, end } = dayBoundsFromISO(iso);
    // Cache Firestore reads per day so re-clicking Generate on the same date is free.
    // Today keeps a short TTL because new deliveries can still arrive; past days can
    // safely cache for much longer since they're closed books.
    const isToday = iso === todayLocalISO();
    const ttlMs = isToday ? 2 * 60_000 : 60 * 60_000;
    // Push the delivered filter to Firestore so we only pay reads for the
    // docs we actually render — cancelled/pending orders no longer count
    // against the daily quota. Requires a composite index on
    // (status ASC, created_at ASC); Firestore will prompt in the console on
    // the first run if missing.
    const delivered = await cachedGetDocs(
      `report:${iso}`,
      () => query(
        collection(db, COL.ORDERS),
        where('status', '==', 'delivered'),
        where('created_at', '>=', Timestamp.fromDate(start)),
        where('created_at', '<',  Timestamp.fromDate(end)),
      ),
      { ttlMs },
    );

    if (delivered.length === 0) {
      out.innerHTML = `
        <div class="rpt-empty">
          <div class="rpt-empty-icon"><i class="far fa-calendar-times"></i></div>
          <h3>No delivered orders</h3>
          <p>Nothing was delivered on <strong>${esc(iso)}</strong>. Try another date.</p>
        </div>`;
      printBtn.disabled = true;
      excelBtn.disabled = true;
      return null;
    }

    const groups = new Map();
    for (const o of delivered) {
      const key = (o.restaurant_name || o.restaurant_id || 'Unknown').toString().trim() || 'Unknown';
      if (!groups.has(key)) groups.set(key, { list: [], restaurant_id: o.restaurant_id || '' });
      groups.get(key).list.push(o);
    }

    let dayGross = 0, dayDiscount = 0, dayDelivery = 0, dayExtra = 0, dayPayable = 0, dayOrders = delivered.length;
    const cards = [];
    const restaurants = [];
    const sortedGroups = [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]));

    for (const [restName, group] of sortedGroups) {
      const list = group.list;
      const vendorMap = await getVendorPriceMap(group.restaurant_id);
      const items = new Map();
      let gross = 0, discount = 0, delivery = 0, extra = 0;
      for (const o of list) {
        gross    += Number(o.total) || 0;
        discount += Number(o.discount) || 0;
        if (Number.isFinite(+o.extra_charges)) extra += +o.extra_charges;
        // Only count delivery cost when the partner-earns toggle is on AND a payout
        // amount has been recorded. Orders with payout_applicable=false, or with no
        // payout_amount set, contribute 0 — no fee-rule fallback.
        if (o.payout_applicable === false) {
          // delivery += 0
        } else if (Number.isFinite(+o.payout_amount)) {
          delivery += +o.payout_amount;
        }
        if (Array.isArray(o.items)) {
          for (const it of o.items) {
            const name = (it?.name || '').trim();
            if (!name) continue;
            const qty = Number(it.qty) || 1;
            items.set(name, (items.get(name) || 0) + qty);
          }
        }
      }
      let payable = 0;
      for (const [name, qty] of items) {
        payable += qty * (vendorMap.get(name) || 0);
      }
      dayGross    += gross;
      dayDiscount += discount;
      dayDelivery += delivery;
      dayExtra    += extra;
      dayPayable  += payable;

      const sortedItems = [...items.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

      restaurants.push({
        name: restName,
        orders: list.length,
        items: sortedItems,
        vendorMap,
        gross, discount, delivery, extra, payable,
      });

      const totalQty = sortedItems.reduce((s, [, q]) => s + (Number(q) || 0), 0);
      const rows = sortedItems
        .map(([name, qty]) => {
          const vp = Number.isFinite(vendorMap.get(name)) ? vendorMap.get(name) : 0;
          const line = qty * vp;
          return `<tr><td>${esc(name)}</td><td>${qty}</td><td>${fmtINR2(vp)}</td><td>${fmtINR2(line)}</td></tr>`;
        })
        .join('');

      const initial = (restName.trim().charAt(0) || '?').toUpperCase();

      cards.push(`
        <details class="report-card" open>
          <summary>
            <span class="rest-name">
              <span class="rest-avatar" aria-hidden="true">${esc(initial)}</span>
              <span class="rest-label">
                <b>${esc(restName)}</b>
                <span class="rest-meta"><i class="fas fa-receipt"></i> ${list.length} order${list.length === 1 ? '' : 's'}</span>
              </span>
            </span>
            <span class="rest-delivery"><i class="fas fa-motorcycle"></i> ${fmtINR(delivery)}</span>
          </summary>
          <div class="rpt-card-body">
            ${rows
              ? `<table class="items-tbl"><thead><tr><th>Item</th><th>Qty</th><th>Payable Price</th><th>Payable</th></tr></thead><tbody>${rows}</tbody><tfoot><tr><th>Total</th><th>${totalQty}</th><th></th><th>${fmtINR2(payable)}</th></tr></tfoot></table>`
              : `<p class="text-muted" style="margin:10px 0 0;">No line items recorded on these orders.</p>`}
            <div class="rest-footer">
              <div class="foot-cell"><span class="foot-lbl">Gross</span><span class="foot-val">${fmtINR(gross)}</span></div>
              <div class="foot-cell"><span class="foot-lbl">Discount</span><span class="foot-val">${fmtINR(discount)}</span></div>
              <div class="foot-cell"><span class="foot-lbl">Net</span><span class="foot-val">${fmtINR(gross - discount)}</span></div>
              <div class="foot-cell"><span class="foot-lbl">Delivery</span><span class="foot-val">${fmtINR(delivery)}</span></div>
              <div class="foot-cell"><span class="foot-lbl">Extra charges</span><span class="foot-val">${fmtINR(extra)}</span></div>
              <div class="foot-cell"><span class="foot-lbl">Payable Price</span><span class="foot-val">${fmtINR2(payable)}</span></div>
            </div>
          </div>
        </details>
      `);
    }

    const prettyDate = new Date(iso + 'T00:00:00').toLocaleDateString('en-IN', {
      weekday: 'short', day: '2-digit', month: 'short', year: 'numeric',
    });

    out.innerHTML = `
      <div class="rpt-kpis">
        <div class="rpt-kpi">
          <div class="rpt-kpi-head"><i class="far fa-calendar-check"></i> Date</div>
          <div class="rpt-kpi-val">${esc(prettyDate)}</div>
        </div>
        <div class="rpt-kpi">
          <div class="rpt-kpi-head"><i class="fas fa-receipt"></i> Delivered orders</div>
          <div class="rpt-kpi-val">${dayOrders}<small>order${dayOrders === 1 ? '' : 's'}</small></div>
        </div>
        <div class="rpt-kpi">
          <div class="rpt-kpi-head"><i class="fas fa-store"></i> Restaurants</div>
          <div class="rpt-kpi-val">${sortedGroups.length}</div>
        </div>
        <div class="rpt-kpi is-money">
          <div class="rpt-kpi-head"><i class="fas fa-indian-rupee-sign"></i> Gross</div>
          <div class="rpt-kpi-val">${fmtINR(dayGross)}</div>
        </div>
        <div class="rpt-kpi is-warn">
          <div class="rpt-kpi-head"><i class="fas fa-tag"></i> Discount</div>
          <div class="rpt-kpi-val">${fmtINR(dayDiscount)}</div>
        </div>
        <div class="rpt-kpi is-net">
          <div class="rpt-kpi-head"><i class="fas fa-wallet"></i> Net</div>
          <div class="rpt-kpi-val">${fmtINR(dayGross - dayDiscount)}</div>
        </div>
        <div class="rpt-kpi is-cost">
          <div class="rpt-kpi-head"><i class="fas fa-motorcycle"></i> Total delivery cost</div>
          <div class="rpt-kpi-val">${fmtINR(dayDelivery)}</div>
        </div>
        <div class="rpt-kpi is-cost">
          <div class="rpt-kpi-head"><i class="fas fa-indian-rupee-sign"></i> Total extra charges</div>
          <div class="rpt-kpi-val">${fmtINR(dayExtra)}</div>
        </div>
        <div class="rpt-kpi is-cost">
          <div class="rpt-kpi-head"><i class="fas fa-hand-holding-dollar"></i> Payable Price</div>
          <div class="rpt-kpi-val">${fmtINR2(dayPayable)}</div>
        </div>
      </div>
      <div class="rpt-cards">
        ${cards.join('')}
      </div>
    `;
    printBtn.disabled = false;
    excelBtn.disabled = false;
    return {
      iso, dayOrders, dayGross, dayDiscount, dayDelivery, dayExtra, dayPayable,
      restaurants,
    };
  } catch (e) {
    console.error('[report] generate failed', e);
    out.innerHTML = `<p class="text-danger" style="margin:16px 0;">Failed to build report: ${esc(e.message || e)}</p>`;
    printBtn.disabled = true;
    excelBtn.disabled = true;
    return null;
  } finally {
    window.bbDone?.();
  }
}

function exportExcel(data) {
  // Excel opens .xls when the payload is an HTML table with the ms-excel MIME.
  // This avoids pulling in a heavy SheetJS dependency for a single-sheet export.
  const rows = [];
  const money = n => (Number(n) || 0).toFixed(2);

  rows.push(`<tr><th colspan="2" style="font-size:14pt;background:#4f46e5;color:#fff;">BankiBites — Daily Report</th></tr>`);
  rows.push(`<tr><td><b>Date</b></td><td>${esc(data.iso)}</td></tr>`);
  rows.push(`<tr><td><b>Delivered orders</b></td><td>${data.dayOrders}</td></tr>`);
  rows.push(`<tr><td><b>Restaurants</b></td><td>${data.restaurants.length}</td></tr>`);
  rows.push(`<tr><td><b>Gross</b></td><td>${money(data.dayGross)}</td></tr>`);
  rows.push(`<tr><td><b>Discount</b></td><td>${money(data.dayDiscount)}</td></tr>`);
  rows.push(`<tr><td><b>Net</b></td><td>${money(data.dayGross - data.dayDiscount)}</td></tr>`);
  rows.push(`<tr><td><b>Total delivery cost</b></td><td>${money(data.dayDelivery)}</td></tr>`);
  rows.push(`<tr><td><b>Total extra charges</b></td><td>${money(data.dayExtra)}</td></tr>`);
  rows.push(`<tr><td><b>Payable Price</b></td><td>${money(data.dayPayable)}</td></tr>`);
  rows.push(`<tr><td colspan="4">&nbsp;</td></tr>`);

  for (const r of data.restaurants) {
    rows.push(`<tr><th colspan="4" style="background:#f3f4f6;font-size:12pt;">${esc(r.name)} — ${r.orders} order${r.orders === 1 ? '' : 's'}</th></tr>`);
    rows.push(`<tr><th style="background:#e5e7eb;">Item</th><th style="background:#e5e7eb;">Qty</th><th style="background:#e5e7eb;">Payable Price</th><th style="background:#e5e7eb;">Payable</th></tr>`);
    if (r.items.length === 0) {
      rows.push(`<tr><td colspan="4"><i>No line items recorded</i></td></tr>`);
    } else {
      let totalQty = 0;
      for (const [name, qty] of r.items) {
        const vp = Number.isFinite(r.vendorMap?.get(name)) ? r.vendorMap.get(name) : 0;
        const line = qty * vp;
        totalQty += Number(qty) || 0;
        rows.push(`<tr><td>${esc(name)}</td><td>${qty}</td><td>${money(vp)}</td><td>${money(line)}</td></tr>`);
      }
      rows.push(`<tr><td><b>Total</b></td><td><b>${totalQty}</b></td><td></td><td><b>${money(r.payable)}</b></td></tr>`);
    }
    rows.push(`<tr><td><b>Gross</b></td><td colspan="3">${money(r.gross)}</td></tr>`);
    rows.push(`<tr><td><b>Discount</b></td><td colspan="3">${money(r.discount)}</td></tr>`);
    rows.push(`<tr><td><b>Net</b></td><td colspan="3">${money(r.gross - r.discount)}</td></tr>`);
    rows.push(`<tr><td><b>Delivery cost</b></td><td colspan="3">${money(r.delivery)}</td></tr>`);
    rows.push(`<tr><td><b>Extra charges</b></td><td colspan="3">${money(r.extra)}</td></tr>`);
    rows.push(`<tr><td><b>Payable Price</b></td><td colspan="3">${money(r.payable)}</td></tr>`);
    rows.push(`<tr><td colspan="4">&nbsp;</td></tr>`);
  }

  const html = `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns="http://www.w3.org/TR/REC-html40">
<head><meta charset="utf-8"><!--[if gte mso 9]><xml><x:ExcelWorkbook><x:ExcelWorksheets><x:ExcelWorksheet><x:Name>Daily Report</x:Name><x:WorksheetOptions><x:DisplayGridlines/></x:WorksheetOptions></x:ExcelWorksheet></x:ExcelWorksheets></x:ExcelWorkbook></xml><![endif]--></head>
<body><table border="1" cellspacing="0" cellpadding="4">${rows.join('')}</table></body></html>`;

  const blob = new Blob(['﻿' + html], { type: 'application/vnd.ms-excel' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `bankibites-daily-report-${data.iso}.xls`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function generateGroceryReport(db, out, printBtn, excelBtn) {
  window.bbBusy?.('Building grocery shopping list…');
  try {
    // Narrow the Firestore scan to the last 3 days (today + 2 prior). Pending orders
    // (`order_confirmed`/`assigned`) that pre-date this window are stale and shouldn't
    // bias the pick-list anyway. The time filter alone keeps the server-side read
    // count bounded by recent volume instead of lifetime volume.
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2, 0, 0, 0, 0);
    const end   = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0);
    const windowKey = `${start.getFullYear()}-${String(start.getMonth()+1).padStart(2,'0')}-${String(start.getDate()).padStart(2,'0')}`;
    const orders = await cachedGetDocs(
      `grocery-report:pending:${windowKey}`,
      () => query(
        collection(db, COL.GROCERY_ORDERS),
        where('created_at', '>=', Timestamp.fromDate(start)),
        where('created_at', '<',  Timestamp.fromDate(end)),
      ),
      { ttlMs: 60_000 },
    );
    const pending = orders.filter(o => o.status === 'order_confirmed' || o.status === 'assigned');

    if (pending.length === 0) {
      out.innerHTML = `
        <div class="rpt-empty">
          <div class="rpt-empty-icon"><i class="fas fa-basket-shopping"></i></div>
          <h3>No pending grocery orders</h3>
          <p>Nothing is currently in <code>order_confirmed</code> or <code>assigned</code> state.</p>
        </div>`;
      printBtn.disabled = true;
      excelBtn.disabled = true;
      return null;
    }

    const confirmedCount = pending.filter(o => o.status === 'order_confirmed').length;
    const assignedCount  = pending.filter(o => o.status === 'assigned').length;

    // Per-order financials — grocery has no discount field, so Net = Gross (items only).
    // Grand total adds the locked (or estimated) delivery fee plus any admin-entered
    // extra charges (e.g. out-of-zone fee) per order.
    let grossSales = 0, deliveryFees = 0, extraCharges = 0;
    for (const o of pending) {
      grossSales   += Number(o.subtotal) || 0;
      deliveryFees += Number(o.delivery_fee_final ?? o.delivery_fee_estimated ?? 0);
      extraCharges += Number(o.extra_charges) || 0;
    }
    const netSales   = grossSales;
    const grandTotal = grossSales + deliveryFees + extraCharges;

    const agg = new Map();
    for (const o of pending) {
      if (!Array.isArray(o.items)) continue;
      for (const it of o.items) {
        const id = it?.id != null && it.id !== '' ? String(it.id) : (it?.name || '').trim();
        if (!id) continue;
        const name = (it?.name || '').trim() || id;
        const unit = (it?.unit || '').toString().trim();
        const price = Number(it?.price) || 0;
        const qty = Number(it?.qty) || 0;
        const prev = agg.get(id);
        if (prev) {
          prev.qty += qty;
          if (price > 0) prev.price = price;
          if (!prev.unit && unit) prev.unit = unit;
        } else {
          agg.set(id, { id, name, unit, price, qty });
        }
      }
    }

    const vendorMap = await getGroceryVendorPriceMap();
    const rows = [...agg.values()]
      .map(r => {
        const vp = Number(vendorMap.get(String(r.id))) || 0;
        return { ...r, vendorPrice: vp, totalVendorPrice: vp * r.qty };
      })
      .sort((a, b) =>
        b.qty - a.qty || a.name.localeCompare(b.name) || String(a.id).localeCompare(String(b.id))
      );
    const totalPrice       = rows.reduce((s, r) => s + r.price, 0);
    const totalQty         = rows.reduce((s, r) => s + r.qty, 0);
    const orderValue       = rows.reduce((s, r) => s + r.price * r.qty, 0);
    const totalVendorPrice = rows.reduce((s, r) => s + r.vendorPrice, 0);
    const totalVendorCost  = rows.reduce((s, r) => s + r.totalVendorPrice, 0);

    const todayIso = todayLocalISO();
    const prettyDate = new Date(todayIso + 'T00:00:00').toLocaleDateString('en-IN', {
      weekday: 'short', day: '2-digit', month: 'short', year: 'numeric',
    });

    const bodyRows = rows.map(r => `
      <tr>
        <td>${esc(r.id)}</td>
        <td>${esc(r.name)}</td>
        <td>${esc(r.unit || '')}</td>
        <td>${r.qty}</td>
        <td>${fmtINR2(r.vendorPrice)}</td>
        <td>${fmtINR2(r.price)}</td>
        <td>${fmtINR2(r.totalVendorPrice)}</td>
        <td>${fmtINR2(r.price * r.qty)}</td>
      </tr>`).join('');

    out.innerHTML = `
      <div class="rpt-kpis">
        <div class="rpt-kpi">
          <div class="rpt-kpi-head"><i class="far fa-calendar-check"></i> Generated</div>
          <div class="rpt-kpi-val">${esc(prettyDate)}</div>
        </div>
        <div class="rpt-kpi">
          <div class="rpt-kpi-head"><i class="fas fa-receipt"></i> Pending orders</div>
          <div class="rpt-kpi-val">${pending.length}<small>order${pending.length === 1 ? '' : 's'}</small></div>
        </div>
        <div class="rpt-kpi">
          <div class="rpt-kpi-head"><i class="fas fa-circle-check"></i> Order confirmed</div>
          <div class="rpt-kpi-val">${confirmedCount}</div>
        </div>
        <div class="rpt-kpi">
          <div class="rpt-kpi-head"><i class="fas fa-user-check"></i> Assigned</div>
          <div class="rpt-kpi-val">${assignedCount}</div>
        </div>
        <div class="rpt-kpi">
          <div class="rpt-kpi-head"><i class="fas fa-boxes-stacked"></i> Distinct products</div>
          <div class="rpt-kpi-val">${rows.length}</div>
        </div>
        <div class="rpt-kpi is-money">
          <div class="rpt-kpi-head"><i class="fas fa-indian-rupee-sign"></i> Gross sales</div>
          <div class="rpt-kpi-val">${fmtINR2(grossSales)}</div>
        </div>
        <div class="rpt-kpi is-net">
          <div class="rpt-kpi-head"><i class="fas fa-wallet"></i> Net sales</div>
          <div class="rpt-kpi-val">${fmtINR2(netSales)}</div>
        </div>
        <div class="rpt-kpi is-cost">
          <div class="rpt-kpi-head"><i class="fas fa-motorcycle"></i> Delivery fees</div>
          <div class="rpt-kpi-val">${fmtINR2(deliveryFees)}</div>
        </div>
        <div class="rpt-kpi is-cost">
          <div class="rpt-kpi-head"><i class="fas fa-indian-rupee-sign"></i> Extra charges</div>
          <div class="rpt-kpi-val">${fmtINR2(extraCharges)}</div>
        </div>
        <div class="rpt-kpi is-money">
          <div class="rpt-kpi-head"><i class="fas fa-hand-holding-dollar"></i> Grand total</div>
          <div class="rpt-kpi-val">${fmtINR2(grandTotal)}</div>
        </div>
      </div>
      <details class="report-card" open>
        <summary>
          <span class="rest-name">
            <span class="rest-avatar" aria-hidden="true"><i class="fas fa-basket-shopping"></i></span>
            <span class="rest-label">
              <b>Grocery shopping list</b>
              <span class="rest-meta"><i class="fas fa-receipt"></i> ${pending.length} pending order${pending.length === 1 ? '' : 's'}</span>
            </span>
          </span>
        </summary>
        <div class="rpt-card-body">
          <table class="items-tbl">
            <thead>
              <tr><th>Product ID</th><th>Name</th><th>Unit</th><th>Qty</th><th>Vendor Price</th><th>Each Price</th><th>Total Vendor Price</th><th>Total Price</th></tr>
            </thead>
            <tbody>${bodyRows}</tbody>
            <tfoot>
              <tr><th>Total</th><th></th><th></th><th>${totalQty}</th><th></th><th></th><th>${fmtINR2(totalVendorCost)}</th><th>${fmtINR2(orderValue)}</th></tr>
            </tfoot>
          </table>
        </div>
      </details>
    `;
    printBtn.disabled = false;
    excelBtn.disabled = false;
    return {
      kind: 'grocery', iso: todayIso, rows,
      orderCount: pending.length, confirmedCount, assignedCount,
      totalPrice, totalQty, orderValue, totalVendorPrice, totalVendorCost,
      grossSales, netSales, deliveryFees, extraCharges, grandTotal,
    };
  } catch (e) {
    console.error('[report] generateGroceryReport failed', e);
    out.innerHTML = `<p class="text-danger" style="margin:16px 0;">Failed to build grocery report: ${esc(e.message || e)}</p>`;
    printBtn.disabled = true;
    excelBtn.disabled = true;
    return null;
  } finally {
    window.bbDone?.();
  }
}

function exportGroceryExcel(data) {
  const money = n => (Number(n) || 0).toFixed(2);
  const rows = [];

  rows.push(`<tr><th colspan="8" style="font-size:14pt;background:#4f46e5;color:#fff;">BankiBites — Grocery Shopping List</th></tr>`);
  rows.push(`<tr><td><b>Generated</b></td><td colspan="7">${esc(data.iso)}</td></tr>`);
  rows.push(`<tr><td><b>Pending orders</b></td><td colspan="7">${data.orderCount}</td></tr>`);
  rows.push(`<tr><td><b>Order confirmed</b></td><td colspan="7">${data.confirmedCount}</td></tr>`);
  rows.push(`<tr><td><b>Assigned</b></td><td colspan="7">${data.assignedCount}</td></tr>`);
  rows.push(`<tr><td><b>Distinct products</b></td><td colspan="7">${data.rows.length}</td></tr>`);
  rows.push(`<tr><td><b>Gross sales</b></td><td colspan="7">${money(data.grossSales)}</td></tr>`);
  rows.push(`<tr><td><b>Net sales</b></td><td colspan="7">${money(data.netSales)}</td></tr>`);
  rows.push(`<tr><td><b>Delivery fees</b></td><td colspan="7">${money(data.deliveryFees)}</td></tr>`);
  rows.push(`<tr><td><b>Extra charges</b></td><td colspan="7">${money(data.extraCharges)}</td></tr>`);
  rows.push(`<tr><td><b>Grand total</b></td><td colspan="7">${money(data.grandTotal)}</td></tr>`);
  rows.push(`<tr><td colspan="8">&nbsp;</td></tr>`);

  rows.push(`<tr><th style="background:#e5e7eb;">Product ID</th><th style="background:#e5e7eb;">Name</th><th style="background:#e5e7eb;">Unit</th><th style="background:#e5e7eb;">Qty</th><th style="background:#e5e7eb;">Vendor Price</th><th style="background:#e5e7eb;">Each Price</th><th style="background:#e5e7eb;">Total Vendor Price</th><th style="background:#e5e7eb;">Total Price</th></tr>`);
  for (const r of data.rows) {
    rows.push(`<tr><td>${esc(r.id)}</td><td>${esc(r.name)}</td><td>${esc(r.unit || '')}</td><td>${r.qty}</td><td>${money(r.vendorPrice)}</td><td>${money(r.price)}</td><td>${money(r.totalVendorPrice)}</td><td>${money(r.price * r.qty)}</td></tr>`);
  }
  rows.push(`<tr><td><b>Total</b></td><td></td><td></td><td><b>${data.totalQty}</b></td><td></td><td></td><td><b>${money(data.totalVendorCost)}</b></td><td><b>${money(data.orderValue)}</b></td></tr>`);

  const html = `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns="http://www.w3.org/TR/REC-html40">
<head><meta charset="utf-8"><!--[if gte mso 9]><xml><x:ExcelWorkbook><x:ExcelWorksheets><x:ExcelWorksheet><x:Name>Grocery Pending</x:Name><x:WorksheetOptions><x:DisplayGridlines/></x:WorksheetOptions></x:ExcelWorksheet></x:ExcelWorksheets></x:ExcelWorkbook></xml><![endif]--></head>
<body><table border="1" cellspacing="0" cellpadding="4">${rows.join('')}</table></body></html>`;

  const blob = new Blob(['﻿' + html], { type: 'application/vnd.ms-excel' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `bankibites-grocery-pending-${data.iso}.xls`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
