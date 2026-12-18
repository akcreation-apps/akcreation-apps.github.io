import { COL, invalidateCache } from '../firebase-config.js';
import { initNotifySync, syncOrder, syncOrderDelete, syncPartnerAvailabilityPing } from '../notify-sync.js';
import { encodePayToken } from '../pay-token.js';
import { invalidateCustomersCache } from './customers-tab.js';
import { invalidateStaffPagedCache } from './staff.js';
import { loadCustomers, searchCustomers, openCustomerModal, setActiveOffer, clearActiveOffer } from './customers.js';
import {
  collection, query, onSnapshot, doc, updateDoc, deleteDoc, setDoc, getDoc, getDocs, where, Timestamp, orderBy, limit, startAfter, deleteField,
} from 'https://www.gstatic.com/firebasejs/9.20.0/firebase-firestore.js';
import {
  loadFeeRules, feeForOrder, toDateSafe, chartPalette, whenChartReady, isDelivered, fmtINR,
  wireStatsBlockResize, netRevenue, truncateName,
} from '../analytics.js';
import { paintLastFetchedInto } from './dashboard.js';

// Detached whenever renderOrders re-mounts, so we never accumulate live listeners
// on the orders collection across tab switches.
let _ordersUnsub = null;

// Cached partner → WhatsApp-group-URL map. Pre-loaded once in renderOrders()
// so the per-card "Send to restaurant" button can read the URL without a
// Firestore round-trip on every click. The partner doc id is a name-slug
// (e.g. "the-cafe-darbar") but orders carry a short restaurant_id ("TCD")
// — so we index each partner under every key we might later match against:
// the doc id, the lowercased name, the trailing path segment of the public
// URL (that's usually the restaurant_id's folder, e.g. "TCD"), and both
// casings of each.
let _partnerGroupUrlByKey = new Map();
let _partnerPhoneByKey    = new Map();
function addPartnerIndex(key, url) {
  if (!key || !url) return;
  const k = String(key).trim();
  if (!k) return;
  _partnerGroupUrlByKey.set(k, url);
  _partnerGroupUrlByKey.set(k.toLowerCase(), url);
  _partnerGroupUrlByKey.set(k.toUpperCase(), url);
}
function addPartnerPhoneIndex(key, phone) {
  if (!key || !phone) return;
  const k = String(key).trim();
  if (!k) return;
  _partnerPhoneByKey.set(k, phone);
  _partnerPhoneByKey.set(k.toLowerCase(), phone);
  _partnerPhoneByKey.set(k.toUpperCase(), phone);
}
function indexPartner(id, data) {
  const url   = data?.whatsapp_group_url;
  const phone = String(data?.point_of_contact || '').replace(/\D/g, '');
  if (url) {
    addPartnerIndex(id, url);
    addPartnerIndex(data.name, url);
  }
  if (phone) {
    addPartnerPhoneIndex(id, phone);
    addPartnerPhoneIndex(data.name, phone);
  }
  // Trailing folder segment of the public URL — e.g. ".../TCD/" -> "TCD".
  const u = String(data.url || '').replace(/[?#].*$/, '').replace(/\/+$/, '');
  const seg = u.split('/').pop();
  if (url)   addPartnerIndex(seg, url);
  if (phone) addPartnerPhoneIndex(seg, phone);
}
function partnerGroupUrlFor(o) {
  if (!o) return '';
  const candidates = [
    o.restaurant_id,
    o.restaurant_name,
    // The storefront sometimes stores the folder name on the order itself
    // (see onboarding-tool templates); harmless to try.
    o.restaurant_folder,
  ];
  for (const c of candidates) {
    if (!c) continue;
    const url = _partnerGroupUrlByKey.get(c)
      || _partnerGroupUrlByKey.get(String(c).toLowerCase())
      || _partnerGroupUrlByKey.get(String(c).toUpperCase());
    if (url) return url;
  }
  return '';
}
function partnerPhoneFor(o) {
  if (!o) return '';
  const candidates = [o.restaurant_id, o.restaurant_name, o.restaurant_folder];
  for (const c of candidates) {
    if (!c) continue;
    const phone = _partnerPhoneByKey.get(c)
      || _partnerPhoneByKey.get(String(c).toLowerCase())
      || _partnerPhoneByKey.get(String(c).toUpperCase());
    if (phone) return phone;
  }
  return '';
}

// ── Per-restaurant ETA loader ──────────────────────────────────────────────
// Reads etaMinutes straight from each restaurant's own /<folder>/restaurant.js
// so the Notify-ETA dialog defaults match the value the restaurant configured
// for their own cart. Cached per restaurant_id for the tab's lifetime.
//
// Folder resolution — tried in order:
//   1. Explicit override map (for the pre-onboarding-tool folders whose names
//      don't follow the current convention).
//   2. restaurant_id as-is (e.g. "TCD", "MCH", "A1", "Unique" — same casing).
//   3. restaurant_id.toLowerCase() (matches the onboarding-tool convention:
//      folder = prefix.lower(), restaurant_id = prefix.upper()).
// This means new restaurants created via /onboarding-tool need no code change.
const _restaurantIdToFolder = {
  ANVISHA: 'Anvisha-Kitchen',
  'BISWAL-BAKERY': 'Biswal',
  'HELLO-PIZZA': 'Hello-Pizza',
};
const _etaCache = new Map(); // restaurant_id -> minutes (or null when unavailable)
const _etaInflight = new Map();
async function _fetchEta(folder) {
  const res = await fetch(`../../${folder}/restaurant.js?v=${Date.now()}`);
  if (!res.ok) throw new Error(`restaurant.js ${res.status}`);
  const text = await res.text();
  const m = text.match(/etaMinutes\s*:\s*(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}
async function loadRestaurantEtaMinutes(restaurantId) {
  if (!restaurantId) return null;
  if (_etaCache.has(restaurantId)) return _etaCache.get(restaurantId);
  if (_etaInflight.has(restaurantId)) return _etaInflight.get(restaurantId);
  const candidates = [];
  if (_restaurantIdToFolder[restaurantId]) candidates.push(_restaurantIdToFolder[restaurantId]);
  candidates.push(restaurantId);
  if (restaurantId.toLowerCase() !== restaurantId) candidates.push(restaurantId.toLowerCase());
  const p = (async () => {
    for (const folder of candidates) {
      try {
        const mins = await _fetchEta(folder);
        if (Number.isFinite(mins)) {
          _etaCache.set(restaurantId, mins);
          return mins;
        }
      } catch (err) {
        // try the next candidate — 404 on first is normal for tool-created folders
      }
    }
    console.warn(`[orders] eta unavailable for ${restaurantId} (tried: ${candidates.join(', ')})`);
    _etaCache.set(restaurantId, null);
    return null;
  })().finally(() => _etaInflight.delete(restaurantId));
  _etaInflight.set(restaurantId, p);
  return p;
}

// New-order alert plumbing. State is module-scoped so a Firestore snapshot
// during an admin's session doesn't re-alert on orders they've already seen.
let _newOrderState = null;
function initNewOrderAlerts() {
  if (_newOrderState) return _newOrderState;
  _newOrderState = {
    seenIds: new Set(),
    prevStatus: new Map(),
    firstSnapshot: true,
    badgeCount: 0,
    origTitle: document.title,
    flashTimer: null,
    audioCtx: null,
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && isOrdersTabActive()) clearNewOrderCues();
  });
  document.getElementById('tab-btn-orders')?.addEventListener('click', clearNewOrderCues);
  return _newOrderState;
}
function isOrdersTabActive() {
  return !!document.getElementById('tab-btn-orders')?.classList.contains('active');
}
function playNewOrderChime() {
  const s = _newOrderState;
  try {
    if (!s.audioCtx) s.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const ctx = s.audioCtx;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const t0 = ctx.currentTime;
    [[880, 0], [1320, 0.18]].forEach(([freq, delay]) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0, t0 + delay);
      gain.gain.linearRampToValueAtTime(0.25, t0 + delay + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + delay + 0.35);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t0 + delay);
      osc.stop(t0 + delay + 0.4);
    });
  } catch {}
}
function showNewOrderBrowserNotification(order) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const name = order.customer?.name || order.customer_name || 'Customer';
  const total = order.total ?? order.total_amount;
  try {
    new Notification('New BankiBites order', {
      body: `${name}${total != null ? ' — ₹' + total : ''}`,
      icon: '/banki-bites/banki-bites-logo.png',
      tag: order.id,
    });
  } catch {}
}
function shortOrderRef(order) {
  const id = order.id || '';
  return id ? `#${id.slice(-6).toUpperCase()}` : '';
}
function showStatusBrowserNotification(kind, order) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const ref = shortOrderRef(order);
  const name = order.customer?.name || order.customer_name || 'Customer';
  const total = order.total ?? order.total_amount;
  let title, body;
  if (kind === 'out_for_delivery') {
    title = `Order ${ref} out for delivery`;
    body = `${name} — on the way`;
  } else {
    title = `Order ${ref} delivered ✓`;
    body = `${name}${total != null ? ' — ₹' + total + ' collected' : ''}`;
  }
  try {
    new Notification(title, {
      body,
      icon: '/banki-bites/banki-bites-logo.png',
      tag: `${order.id}:${kind}`,
    });
  } catch {}
}
function bumpOrdersBadge() {
  const s = _newOrderState;
  s.badgeCount++;
  const btn = document.getElementById('tab-btn-orders');
  if (!btn) return;
  let badge = btn.querySelector('.tab-badge');
  if (!badge) {
    badge = document.createElement('span');
    badge.className = 'tab-badge';
    badge.setAttribute('aria-label', 'new orders');
    btn.appendChild(badge);
  }
  badge.textContent = s.badgeCount > 99 ? '99+' : String(s.badgeCount);
}
function startTitleFlash() {
  const s = _newOrderState;
  if (s.flashTimer) return;
  let on = false;
  s.flashTimer = setInterval(() => {
    on = !on;
    document.title = on ? '🔔 New order!' : s.origTitle;
  }, 1000);
}
function clearNewOrderCues() {
  const s = _newOrderState;
  if (!s) return;
  s.badgeCount = 0;
  document.getElementById('tab-btn-orders')?.querySelector('.tab-badge')?.remove();
  if (s.flashTimer) { clearInterval(s.flashTimer); s.flashTimer = null; }
  document.title = s.origTitle;
}
function alertNewOrder(order) {
  playNewOrderChime();
  const background = document.visibilityState === 'hidden' || !isOrdersTabActive();
  if (background) {
    showNewOrderBrowserNotification(order);
    bumpOrdersBadge();
    startTitleFlash();
  }
}
// Soft, single-tone chime for informational status transitions (out for
// delivery / delivered). Distinct pitch from the new-order chime so the
// admin can tell them apart by ear.
function playStatusChime(kind) {
  const s = _newOrderState;
  try {
    if (!s.audioCtx) s.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const ctx = s.audioCtx;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const t0 = ctx.currentTime;
    // out_for_delivery: two rising blips. delivered: single mellow tone.
    const notes = kind === 'out_for_delivery'
      ? [[660, 0], [990, 0.14]]
      : [[520, 0]];
    notes.forEach(([freq, delay]) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0, t0 + delay);
      gain.gain.linearRampToValueAtTime(0.15, t0 + delay + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + delay + 0.4);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t0 + delay);
      osc.stop(t0 + delay + 0.45);
    });
  } catch {}
}

const orderCharts = new Map();
function mountOrderChart(id, config) {
  const old = orderCharts.get(id);
  if (old) { try { old.destroy(); } catch {} }
  const el = document.getElementById(id);
  if (!el || !window.Chart) return null;
  const c = new Chart(el.getContext('2d'), config);
  orderCharts.set(id, c);
  return c;
}

const STATUSES = ['new', 'assigned', 'out_for_delivery', 'delivered', 'cancelled', 'fake'];
// When the admin expands an order card that has no ETA yet, the ETA input is
// auto-prefilled to now + this many minutes so the admin has a sensible
// starting point they can accept or edit.
// No ETA is written to Firestore until the admin explicitly saves.
const ETA_MINUTES_PREFILL_ON_EXPAND = 35;

function formatEta(ts) {
  if (!ts?.toDate) return '';
  const d = ts.toDate();
  return d.toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}

// Short relative time for ack chips: "4s ago", "2m ago", "1h ago", "3d ago".
function relTimeShort(ts) {
  const ms = ts?.toMillis?.() ?? (ts instanceof Date ? ts.getTime() : null);
  if (!ms) return '';
  const diff = Math.max(0, Date.now() - ms);
  const s = Math.floor(diff / 1000);
  if (s < 60)  return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60)  return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24)  return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

// Normalises a user-typed phone number: strips +91/91 prefix, spaces, dashes,
// parens. Returns just the trailing 10 digits if recognisable, else null.
function normalisePhone(raw) {
  if (!raw) return '';
  let s = String(raw).trim().replace(/[^\d+]/g, '');
  if (s.startsWith('+91')) s = s.slice(3);
  else if (s.startsWith('91') && s.length === 12) s = s.slice(2);
  else if (s.startsWith('0') && s.length === 11) s = s.slice(1);
  return s.replace(/\D/g, '');
}
function isValidPhone(raw) {
  const n = normalisePhone(raw);
  return /^\d{10}$/.test(n);
}

export async function renderOrders(root, db) {
  initNotifySync(db);
  root.innerHTML = `
    <details class="stats-block">
      <summary class="stats-block-head"><i class="fas fa-chart-simple"></i> Today snapshot</summary>
      <div class="stats-block-body">
        <div id="ordersLastFetched" class="text-muted small" style="margin:-4px 0 10px 2px; font-size:0.78rem;">
          <i class="fas fa-clock" aria-hidden="true"></i> <span data-el="text">Checking…</span>
        </div>
        <div id="ordersKpis" class="kpi-grid kpi-grid--compact"></div>
        <div class="chart-grid">
          <div class="chart-card">
            <div class="chart-card-head"><i class="fas fa-clock"></i> Orders by hour (today)</div>
            <div class="chart-card-body"><canvas id="ordersByHour"></canvas></div>
          </div>
          <div class="chart-card">
            <div class="chart-card-head"><i class="fas fa-circle-half-stroke"></i> Status mix (filter)</div>
            <div class="chart-card-body"><canvas id="ordersStatusMix"></canvas></div>
          </div>
        </div>
      </div>
    </details>

    <div class="section-header section-header--compact section-header--end section-header--sticky orders-filter-bar">
      <label class="orders-filter">
        <i class="fas fa-store orders-filter__icon" aria-hidden="true"></i>
        <select id="restaurantFilter" class="orders-filter__select" aria-label="Filter by restaurant">
          <option value="all">All restaurants</option>
        </select>
        <i class="fas fa-chevron-down orders-filter__caret" aria-hidden="true"></i>
      </label>
      <label class="orders-filter">
        <i class="fas fa-motorcycle orders-filter__icon" aria-hidden="true"></i>
        <select id="partnerFilter" class="orders-filter__select" aria-label="Filter by delivery partner">
          <option value="all">All partners</option>
          <option value="unassigned">Unassigned</option>
        </select>
        <i class="fas fa-chevron-down orders-filter__caret" aria-hidden="true"></i>
      </label>
      <label class="orders-filter">
        <i class="fas fa-filter orders-filter__icon" aria-hidden="true"></i>
        <select id="orderFilter" class="orders-filter__select" aria-label="Filter by status">
          <option value="active">Active</option>
          <option value="new">New only</option>
          <option value="assigned">Assigned</option>
          <option value="delivered">Delivered</option>
          <option value="fake">Fake orders</option>
          <option value="all">All</option>
        </select>
        <i class="fas fa-chevron-down orders-filter__caret" aria-hidden="true"></i>
      </label>
      <button type="button" id="clearFilters" class="orders-filter-clear" aria-label="Clear all filters" hidden>
        <i class="fas fa-xmark" aria-hidden="true"></i> Clear
      </button>
    </div>
    <div id="ordersList" class="card-list grid-2"><div class="bb-loader-block">Listening for orders…</div></div>
    <div id="ordersLoadMore" class="text-center my-3" hidden>
      <button type="button" id="ordersLoadMoreBtn" class="btn btn-sm btn-outline-secondary">
        <i class="fas fa-angles-down"></i> Load older 200
      </button>
    </div>
  `;

  try { await whenChartReady(); } catch (e) { console.warn('[orders] Chart.js unavailable:', e.message); }
  wireStatsBlockResize(root.querySelector('.stats-block'));
  const feeRules = await loadFeeRules(db, { force: true });

  // Pre-load staff for the dropdown
  const staffSnap = await getDocs(collection(db, COL.STAFF));
  const staff = [];
  staffSnap.forEach(d => staff.push({ uid: d.id, ...d.data() }));

  // Keep the staff list live so when a partner flips themselves offline (or
  // admin overrides from the staff card) the admin's order-assignment
  // dropdowns + sidebar partner filter reflect it without a page refresh.
  // Mutates `staff` in-place so every closure that already holds a ref
  // (refreshPartnerOptions, order-save handlers) sees the fresh data.
  const _staffUnsub = onSnapshot(collection(db, COL.STAFF), snap => {
    const next = [];
    snap.forEach(d => next.push({ uid: d.id, ...d.data() }));
    staff.length = 0;
    staff.push(...next);
    try { refreshPartnerOptions(); } catch {}
    try { applyStaffAvailabilityToDropdowns(); } catch {}
  });
  // Stop the listener when this orders view is torn down.
  if (typeof root !== 'undefined' && root) {
    const prev = root._staffUnsub;
    if (typeof prev === 'function') try { prev(); } catch {}
    root._staffUnsub = _staffUnsub;
  }

  /**
   * Walk every rendered order card's partner <select data-f="staff"> and
   * reconcile its <option>s with the current `staff` array — so a partner
   * going offline mid-session disappears from fresh selects (except the one
   * who's currently assigned to a given order, which stays visible as
   * "— offline" and disabled, matching the server-render in renderOrderCard).
   */
  function applyStaffAvailabilityToDropdowns() {
    document.querySelectorAll('select[data-f="staff"]').forEach(sel => {
      const assignedUid = sel.value;
      const html = staff
        .filter(s => s.is_active !== false && (s.is_online !== false || assignedUid === s.uid))
        .map(s => {
          const offline = s.is_online === false;
          const label = offline ? `${escapeHtml(s.name)} — offline` : escapeHtml(s.name);
          return `<option value="${s.uid}" ${assignedUid === s.uid ? 'selected' : ''}${offline ? ' disabled' : ''}>${label}</option>`;
        }).join('');
      // Preserve the leading "Unassigned" option (first <option>) so the
      // admin can still clear an assignment.
      const first = sel.querySelector('option[value=""]');
      sel.innerHTML = (first ? first.outerHTML : '') + html;
      if (assignedUid) sel.value = assignedUid;
    });
  }

  // Pre-load partners once so each order card can look up its restaurant's
  // WhatsApp group invite URL without a per-click Firestore read.
  const partnersSnap = await getDocs(collection(db, COL.PARTNERS));
  _partnerGroupUrlByKey = new Map();
  partnersSnap.forEach(d => indexPartner(d.id, d.data() || {}));

  // Pre-load customers for the picker. Held in a Map<phone, customer> and
  // mutated in-place when the admin creates/edits a customer from a card.
  const customers = await loadCustomers(db);

  const listEl = document.getElementById('ordersList');
  const filter = document.getElementById('orderFilter');
  const restaurantFilter = document.getElementById('restaurantFilter');
  const partnerFilter = document.getElementById('partnerFilter');

  // Populate the delivery partner dropdown from the staff collection. Sorted
  // by name; active partners first so the admin's usual picks are up top.
  function refreshPartnerOptions() {
    const active   = staff.filter(s => s.is_active !== false);
    const inactive = staff.filter(s => s.is_active === false);
    const opt = s => `<option value="${escapeAttr(s.uid)}" title="${escapeAttr(s.name || s.email || s.uid)}">${escapeHtml(s.name || s.email || s.uid)}${s.is_active === false ? ' (inactive)' : ''}</option>`;
    const prev = partnerFilter.value || 'all';
    partnerFilter.innerHTML =
      '<option value="all">All partners</option>' +
      '<option value="unassigned">Unassigned</option>' +
      active.sort((a, b) => (a.name || '').localeCompare(b.name || '')).map(opt).join('') +
      inactive.sort((a, b) => (a.name || '').localeCompare(b.name || '')).map(opt).join('');
    // Preserve selection if the partner still exists (or 'all'/'unassigned').
    const valid = new Set(['all', 'unassigned', ...staff.map(s => s.uid)]);
    partnerFilter.value = valid.has(prev) ? prev : 'all';
  }
  refreshPartnerOptions();

  // Rebuild the restaurant <option> list from the orders we've loaded, while
  // preserving the admin's current selection if that restaurant is still
  // present. Cheap to rerun on every snapshot — there are only a handful of
  // restaurants in practice.
  function refreshRestaurantOptions() {
    const names = new Set();
    for (const o of mergedOrders()) {
      const label = (o.restaurant_name || o.restaurant_id || '').trim();
      if (label) names.add(label);
    }
    const sorted = [...names].sort((a, b) => a.localeCompare(b));
    const prev = restaurantFilter.value || 'all';
    // Trim the visible label to keep mobile dropdowns from blowing out the row;
    // the full restaurant name lives on the `title` so it's still discoverable.
    const trimLabel = n => truncateName(n);
    restaurantFilter.innerHTML =
      '<option value="all">All restaurants</option>' +
      sorted.map(n => `<option value="${escapeAttr(n)}" title="${escapeAttr(n)}">${escapeHtml(trimLabel(n))}</option>`).join('');
    restaurantFilter.value = sorted.includes(prev) ? prev : 'all';
  }

  let allOrders = [];
  // One-shot "Load older" pages — orders older than the live-listener window.
  // Kept separate so the listener can keep replacing allOrders without wiping
  // the manually-loaded history.
  let olderOrders = [];
  let olderOrdersExhausted = false;
  // Deduped merge of live window + manually-loaded older pages, newest first.
  function mergedOrders() {
    if (!olderOrders.length) return allOrders;
    const seen = new Set();
    const out = [];
    for (const o of allOrders) { if (!seen.has(o.id)) { seen.add(o.id); out.push(o); } }
    for (const o of olderOrders) { if (!seen.has(o.id)) { seen.add(o.id); out.push(o); } }
    out.sort((a, b) => (b.created_at?.toMillis?.() || 0) - (a.created_at?.toMillis?.() || 0));
    return out;
  }
  function render() {
    const f = filter.value;
    const r = restaurantFilter.value;
    const dp = partnerFilter.value;
    const base = mergedOrders();
    const filtered = base.filter(o => {
      if (r !== 'all') {
        const label = (o.restaurant_name || o.restaurant_id || '').trim();
        if (label !== r) return false;
      }
      if (dp !== 'all') {
        const sid = o.delivery_staff_id;
        if (dp === 'unassigned') { if (sid) return false; }
        else if (sid !== dp) return false;
      }
      if (f === 'fake')   return o.status === 'fake' || o.is_fake === true;
      if (f === 'all')    return true;
      if (f === 'active') return o.status !== 'delivered' && o.status !== 'cancelled' && o.status !== 'fake';
      return o.status === f;
    });
    if (!filtered.length) {
      listEl.innerHTML = `<div class="empty-state"><i class="fas fa-inbox"></i><p>No orders match.</p></div>`;
    } else {
      listEl.innerHTML = '';
      // Auto-suggest "BB N" names for new unprocessed orders missing a customer
      // name — increments past the highest existing BB-prefixed contact and
      // stays unique across multiple unsaved new orders in this render pass.
      const bbRe = /^BB\s+(\d+)/i;
      let nextBb = 1;
      for (const c of customers.values()) {
        const m = (c.name || '').match(bbRe);
        if (m) { const n = parseInt(m[1], 10); if (n >= nextBb) nextBb = n + 1; }
      }
      filtered.forEach(o => {
        let suggestedName = '';
        const isNewUnp = (o.status === 'new' || !o.status) && o.paid_already == null && o.paid_method == null;
        if (isNewUnp && !o.customer?.name) suggestedName = `BB ${nextBb++}`;
        listEl.appendChild(renderOrderCard(db, o, staff, customers, feeRules, suggestedName));
      });
    }
    renderOrdersStats(base, filtered);
    // Orders tab is driven by a live Firestore snapshot, so "last fetched"
    // tracks the moment the latest snapshot landed — updates each time the
    // list re-renders.
    paintLastFetchedInto(document.getElementById('ordersLastFetched'), Date.now());
    // Button visible whenever there's a reasonable chance of older orders —
    // hidden once a Load-older page returns fewer than PAGE_SIZE docs.
    const loadMoreWrap = document.getElementById('ordersLoadMore');
    // Hide when: exhausted, list is empty, OR the filter is "active" (older
    // orders are by definition delivered/cancelled/fake so "Load older" has
    // nothing useful to surface under this filter).
    if (loadMoreWrap) loadMoreWrap.hidden = olderOrdersExhausted || filtered.length === 0 || f === 'active';
  }
  const clearBtn = document.getElementById('clearFilters');
  function updateActiveState() {
    // Highlight each wrapper when its select is off its default value, and
    // reveal the Clear button only when at least one filter is non-default.
    const defaults = { restaurantFilter: 'all', partnerFilter: 'all', orderFilter: 'active' };
    let any = false;
    for (const [id, def] of Object.entries(defaults)) {
      const sel = document.getElementById(id);
      const wrap = sel.closest('.orders-filter');
      const isActive = sel.value !== def;
      wrap.classList.toggle('orders-filter--active', isActive);
      if (isActive) any = true;
    }
    clearBtn.hidden = !any;
  }
  const onChange = () => { updateActiveState(); render(); };
  filter.addEventListener('change', onChange);
  restaurantFilter.addEventListener('change', onChange);
  partnerFilter.addEventListener('change', onChange);
  clearBtn.addEventListener('click', () => {
    restaurantFilter.value = 'all';
    partnerFilter.value = 'all';
    filter.value = 'active';
    onChange();
  });
  updateActiveState();

  const loadMoreBtn = document.getElementById('ordersLoadMoreBtn');
  loadMoreBtn?.addEventListener('click', async () => {
    const existing = mergedOrders();
    const oldest = existing[existing.length - 1];
    const cursorTs = oldest?.created_at;
    if (!cursorTs) return;
    loadMoreBtn.disabled = true;
    const origLabel = loadMoreBtn.innerHTML;
    loadMoreBtn.innerHTML = '<i class="fas fa-circle-notch fa-spin"></i> Loading…';
    try {
      const page = await getDocs(query(
        collection(db, COL.ORDERS),
        where('created_at', '<', cursorTs),
        orderBy('created_at', 'desc'),
        limit(PAGE_SIZE),
      ));
      const added = [];
      page.forEach(d => added.push({ id: d.id, ...d.data() }));
      olderOrders = olderOrders.concat(added);
      if (added.length < PAGE_SIZE) olderOrdersExhausted = true;
      render();
    } catch (err) {
      Swal.fire({ icon: 'error', title: 'Load failed', text: err.message });
    } finally {
      loadMoreBtn.disabled = false;
      loadMoreBtn.innerHTML = origLabel;
    }
  });

  // Live-window = last 60 days. Keeps the listener bounded (the free-tier
  // reads quota was being chewed through by unlimited listeners). Older
  // orders are reachable via the "Load older 200" button below the list,
  // which does one-shot getDocs pages — no extra listener accumulates.
  // LIVE_PAGE_SIZE is the on-subscribe backfill cost; sized to the admin's
  // real working set (BankiBites: ≤10 concurrent active + a handful of
  // recently-delivered for context). The "Load older" pager stays at
  // PAGE_SIZE so an explicit click still fetches a useful batch.
  const LIVE_WINDOW_DAYS = 60;
  const LIVE_PAGE_SIZE = 40;
  const PAGE_SIZE = 200;
  const sinceTs = Timestamp.fromMillis(Date.now() - LIVE_WINDOW_DAYS * 86400000);
  const q = query(
    collection(db, COL.ORDERS),
    where('created_at', '>=', sinceTs),
    orderBy('created_at', 'desc'),
    limit(LIVE_PAGE_SIZE),
  );
  if (_ordersUnsub) { try { _ordersUnsub(); } catch {} _ordersUnsub = null; }
  const alertState = initNewOrderAlerts();

  const REMINDER_COOLDOWN_MS = 15 * 60 * 1000;
  const REMINDER_LS_KEY = 'bb_partner_avail_ping_sent_at';
  function maybePingOfflinePartners(order) {
    // Simple gate: if 1 or fewer active partners are currently online,
    // treat the situation as "nobody to deliver" and WA every other active
    // partner who is NOT online, nudging them to flip Available.
    // Admin-vs-non-admin distinction was unreliable — this just counts heads.
    const active = staff.filter(s => s.is_active !== false);
    const onlineCount = active.filter(s => s.is_online === true).length;
    console.log('[avail-ping] staff=' + staff.length,
      'active=' + active.length,
      'online=' + onlineCount);
    if (onlineCount > 1) {
      console.log('[avail-ping] skip: more than 1 partner is online');
      return;
    }
    const toPing = active
      .filter(s => s.is_online !== true && s.phone)
      .map(s => ({ uid: s.uid, name: s.name || '', phone: s.phone || '' }));
    if (!toPing.length) {
      console.log('[avail-ping] skip: no offline non-admin partner with a phone');
      return;
    }
    const now = Date.now();
    let sentAt = {};
    try { sentAt = JSON.parse(localStorage.getItem(REMINDER_LS_KEY) || '{}'); } catch {}
    const fresh = toPing.filter(p => !sentAt[p.uid] || (now - sentAt[p.uid]) > REMINDER_COOLDOWN_MS);
    if (!fresh.length) {
      console.log('[avail-ping] skip: all offline partners within 15-min cooldown');
      return;
    }
    console.log('[avail-ping] pinging', fresh.map(p => p.name || p.phone));
    // Optimistically mark cooldown BEFORE the fetch so a burst of new orders
    // (3 docs in the same snapshot, or 3 snapshots in <1s) doesn't call the
    // server once per order and spam the same partner. Roll back the cooldown
    // only on a hard server rejection or network error, so transient failures
    // still allow a retry on the next new order.
    fresh.forEach(p => { sentAt[p.uid] = now; });
    try { localStorage.setItem(REMINDER_LS_KEY, JSON.stringify(sentAt)); } catch {}

    syncPartnerAvailabilityPing(fresh, {
      id: order.id,
      short_id: order.short_id || order.id,
      restaurant: order.restaurant_name || order.restaurant_id || order.restaurant || '',
    }).then(res => {
      if (!res || res.success === false) {
        console.warn('[avail-ping] server did not accept — rolling back cooldown');
        let map = {};
        try { map = JSON.parse(localStorage.getItem(REMINDER_LS_KEY) || '{}'); } catch {}
        fresh.forEach(p => { delete map[p.uid]; });
        try { localStorage.setItem(REMINDER_LS_KEY, JSON.stringify(map)); } catch {}
      }
    }).catch(err => {
      console.warn('[avail-ping] unexpected error — rolling back cooldown:', err && err.message);
      let map = {};
      try { map = JSON.parse(localStorage.getItem(REMINDER_LS_KEY) || '{}'); } catch {}
      fresh.forEach(p => { delete map[p.uid]; });
      try { localStorage.setItem(REMINDER_LS_KEY, JSON.stringify(map)); } catch {}
    });
  }

  _ordersUnsub = onSnapshot(q, snap => {
    // Any order mutation (from this tab, another admin, or the delivery app)
    // fires this listener. Bust the shared caches so Dashboard / Staff /
    // Customers / Broadcast pick up the change on their next paint instead
    // of waiting out their TTL.
    invalidateCache('orders');
    invalidateCustomersCache();
    invalidateStaffPagedCache();
    allOrders = [];
    snap.forEach(d => allOrders.push({ id: d.id, ...d.data() }));
    // Alert on newly-inserted "new"-status orders. The very first snapshot is
    // the backfill, so we seed seenIds and skip alerts. Subsequent snapshots
    // only fire for genuine inserts we haven't seen before.
    if (alertState.firstSnapshot) {
      snap.forEach(d => {
        alertState.seenIds.add(d.id);
        alertState.prevStatus.set(d.id, d.data().status || 'new');
      });
      alertState.firstSnapshot = false;
    } else {
      snap.docChanges().forEach(ch => {
        const id = ch.doc.id;
        const data = ch.doc.data();
        const status = data.status || 'new';
        if (ch.type === 'added') {
          if (alertState.seenIds.has(id)) return;
          alertState.seenIds.add(id);
          alertState.prevStatus.set(id, status);
          if (status === 'new') {
            alertNewOrder({ id, ...data });
            // Fire-and-forget email + WA to admin via the local notification server.
            // Partner is null here — assignments happen later from the save flow.
            const orderForSync = { id, ...data };
            const restPhone = partnerPhoneFor(orderForSync);
            if (restPhone) orderForSync.restaurant_phone = restPhone;
            syncOrder(orderForSync, null, 'admin');
            try {
              maybePingOfflinePartners({ id, ...data });
            } catch (err) {
              console.warn('[orders] partner-availability ping failed:', err.message);
            }
          }
        } else if (ch.type === 'modified') {
          const prev = alertState.prevStatus.get(id);
          alertState.prevStatus.set(id, status);
          // Propagate ANY modification to the notification server so its
          // tracking file stays in sync with Firestore. The server's
          // evaluate_sync is idempotent — it only fires new notifications
          // when state actually changes (status flipped to terminal → drops
          // entry; eta changed → resets breach flag; partner changed → DMs
          // the new one). This catches edge paths that bypass the main save
          // flow: toggleFake button, the "Notify ETA" auto-ETA shortcut,
          // and any concurrent admin/partner edit from another device.
          try {
            const orderForSync = { id, ...data };
            const restPhone = partnerPhoneFor(orderForSync);
            if (restPhone) orderForSync.restaurant_phone = restPhone;
            // Look up partner info if an assignment exists.
            const assignedStaff = data.delivery_staff_id
              ? staff.find(s => s.uid === data.delivery_staff_id)
              : null;
            const partner = assignedStaff
              ? { name: assignedStaff.name || '', phone: assignedStaff.phone || '' }
              : null;
            syncOrder(orderForSync, partner, 'admin');
          } catch (err) {
            console.warn('[orders] modified-sync failed:', err.message);
          }
          if (prev === status) return;
          if (status === 'out_for_delivery' || status === 'delivered') {
            playStatusChime(status);
            const background = document.visibilityState === 'hidden' || !isOrdersTabActive();
            if (background) showStatusBrowserNotification(status, { id, ...data });
          }
        } else if (ch.type === 'removed') {
          alertState.prevStatus.delete(id);
        }
      });
    }
    allOrders.sort((a, b) => {
      const ta = a.created_at?.toMillis?.() || 0;
      const tb = b.created_at?.toMillis?.() || 0;
      return tb - ta;
    });
    refreshRestaurantOptions();
    render();
  }, err => {
    listEl.innerHTML = `<div class="empty-state"><i class="fas fa-triangle-exclamation"></i><p>${err.message}</p></div>`;
  });
}

function renderOrdersStats(all, filtered) {
  const p = chartPalette();
  const startOfToday = new Date(); startOfToday.setHours(0,0,0,0);
  const todays = all.filter(o => {
    const t = toDateSafe(o.created_at);
    return t && t.getTime() >= startOfToday.getTime();
  });
  const todaysRevenue = todays.filter(isDelivered).reduce((s, o) => s + netRevenue(o), 0);

  // ETA delay (mins) for delivered orders today, when both delivered_at and eta exist.
  let delaySum = 0, delayN = 0;
  for (const o of todays) {
    if (!isDelivered(o)) continue;
    const dl = toDateSafe(o.delivered_at);
    const eta = toDateSafe(o.eta);
    if (dl && eta) { delaySum += (dl.getTime() - eta.getTime()) / 60000; delayN++; }
  }
  const avgDelay = delayN ? Math.round(delaySum / delayN) : null;

  const kpis = document.getElementById('ordersKpis');
  if (kpis) {
    kpis.innerHTML = `
      <div class="kpi-card kpi-card--sm"><div class="kpi-label">Today orders</div><div class="kpi-value">${todays.length}</div></div>
      <div class="kpi-card kpi-card--sm"><div class="kpi-label">Today revenue</div><div class="kpi-value">${fmtINR(todaysRevenue)}</div></div>
      <div class="kpi-card kpi-card--sm"><div class="kpi-label">Avg ETA delay</div><div class="kpi-value">${avgDelay == null ? '—' : (avgDelay >= 0 ? '+' : '') + avgDelay + ' min'}</div></div>
      <div class="kpi-card kpi-card--sm"><div class="kpi-label">Showing</div><div class="kpi-value">${filtered.length}</div></div>
    `;
  }

  // Orders by hour (today).
  const hours = Array.from({ length: 24 }, () => 0);
  for (const o of todays) {
    const t = toDateSafe(o.created_at);
    if (t) hours[t.getHours()]++;
  }
  mountOrderChart('ordersByHour', {
    type: 'bar',
    data: {
      labels: hours.map((_, h) => `${String(h).padStart(2,'0')}h`),
      datasets: [{ label: 'Orders', data: hours, backgroundColor: p.brand, borderWidth: 0 }],
    },
    options: {
      plugins: { legend: { display: false } },
      scales: { x: { ticks: { autoSkip: true, maxRotation: 0 } }, y: { beginAtZero: true, ticks: { precision: 0 } } },
    },
  });

  // Status mix of currently-filtered list.
  const statusKeys = ['new', 'assigned', 'out_for_delivery', 'delivered', 'cancelled'];
  const counts = statusKeys.map(s => filtered.filter(o => (o.status || 'new') === s).length);
  mountOrderChart('ordersStatusMix', {
    type: 'doughnut',
    data: {
      labels: statusKeys.map(s => s.replace(/_/g, ' ')),
      datasets: [{ data: counts, backgroundColor: statusKeys.map(s => p.status[s]), borderWidth: 0 }],
    },
    options: { plugins: { legend: { position: 'bottom' } }, cutout: '60%' },
  });

}

function renderOrderCard(db, o, staff, customers, feeRules, suggestedName = '') {
  const canDeleteOrder = window.__bbAdminRole !== 'manager';
  // Managers handle live orders too, so they need the same customer payment
  // link action as admins.
  const canGeneratePayLink = true;
  const isFake = o.status === 'fake' || o.is_fake === true;
  const card = document.createElement('details');
  card.className = `entity-card order-card${isFake ? ' order-card--fake' : ''}`;
  const created = o.created_at?.toDate ? o.created_at.toDate() : new Date();
  const status = o.status || 'new';
  const itemsHtml = (o.items || []).map(i =>
    `<li>${i.qty} × ${escapeHtml(i.name)} <span class="text-muted">— ₹${i.price ?? '?'}</span></li>`
  ).join('');

  const cust = o.customer || {};
  // Active thank-you offer for this customer, if any. Sourced from the
  // in-memory customers map already loaded for the picker — no extra read.
  // Considered active only when the valid_until date hasn't passed.
  const activeOffer = (() => {
    const c = cust.phone ? customers.get(cust.phone) : null;
    if (!c) return null;
    const amt = Number(c.active_offer_amount);
    const until = String(c.active_offer_valid_until || '');
    if (!Number.isFinite(amt) || amt <= 0) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(until)) return null;
    const today = new Date(); today.setHours(0,0,0,0);
    const todayStr = `${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,'0')}-${String(today.getDate()).padStart(2,'0')}`;
    if (until < todayStr) return null;
    const d = new Date(until + 'T00:00:00');
    const expiryLabel = `${d.getDate()} ${d.toLocaleDateString('en-IN', { month: 'short' })}`;
    return { amount: amt, validUntil: until, expiryLabel };
  })();
  // For brand-new orders with no customer name yet, fall back to the
  // caller-supplied "BB N" suggestion so the admin can review-and-save.
  const effectiveName = cust.name || suggestedName || '';
  // Pre-populate delivery address from the order's "place" (where the customer
  // ordered from) when no explicit address has been entered yet.
  const prefilledAddress = cust.address || o.place || '';
  // For brand-new orders that haven't had any payment info recorded yet,
  // pre-fill as UPI paid so the admin just reviews and saves rather than
  // entering data from scratch. The toggle is disabled on these orders.
  const isNewUnprocessed = o.status === 'new' && o.paid_already == null && o.paid_method == null;
  const paymentCollected = isNewUnprocessed ? false : (o.payment_collected === false ? false : true);
  const payoutApplicable = o.payout_applicable !== false;

  // Only online + active partners appear in the assignment dropdown. If the
  // order is already assigned to someone who's now offline, keep them in the
  // list (as "— offline") so the admin can see the current assignee and
  // re-assign if needed instead of being confused by a missing name.
  const staffOptions = staff
    .filter(s => s.is_active !== false && (s.is_online !== false || o.delivery_staff_id === s.uid))
    .map(s => {
      const offline = s.is_online === false;
      const label = offline ? `${escapeHtml(s.name)} — offline` : escapeHtml(s.name);
      return `<option value="${s.uid}" ${o.delivery_staff_id === s.uid ? 'selected' : ''}${offline ? ' disabled' : ''}>${label}</option>`;
    }).join('');

  // Contact summary line when collapsed
  const contactSummary = effectiveName || cust.phone
    ? `${escapeHtml(effectiveName)}${cust.phone ? ' · ' + escapeHtml(cust.phone) : ''}`
    : '<em>Not added</em>';

  // Fake orders never had a real transaction — hide the PAID/UNPAID chip
  // entirely so the row doesn't misleadingly read as collected money.
  const paymentBadge = isFake
    ? ''
    : (paymentCollected
        ? '<span class="status-pill status-paid">PAID</span>'
        : '<span class="status-pill status-unpaid">UNPAID</span>');

  // Partner Approve/Reject chip: single at-a-glance signal that proves a human
  // tapped a button on the partner's app — no FCM dependency.
  //   • Accepted  — partner tapped Approve (green)
  //   • Rejected  — partner tapped Reject (red); admin needs to reassign
  //   • Waiting   — assigned but neither button tapped yet (gray)
  const ackChips = (() => {
    if (!o.delivery_staff_id) return '';
    if (o.status === 'delivered' || o.status === 'cancelled' || o.status === 'fake') return '';
    if (o.partner_approved_at) {
      return `<span class="status-pill status-ack-approved" title="Partner approved — order is actively on their plate"><i class="fas fa-check"></i> Accepted ${relTimeShort(o.partner_approved_at)}</span>`;
    }
    if (o.partner_rejected_at) {
      return `<span class="status-pill status-ack-rejected" title="Partner rejected — reassign to someone else"><i class="fas fa-xmark"></i> Rejected ${relTimeShort(o.partner_rejected_at)}</span>`;
    }
    return `<span class="status-pill status-ack-waiting" title="Assigned but partner hasn't tapped Approve or Reject yet"><i class="fas fa-hourglass-half"></i> Waiting</span>`;
  })();

  // Courier payout at-a-glance chip so admins don't need to expand each
  // order just to see what the rider earns on it.
  const payoutChip = (() => {
    if (!payoutApplicable) return '';
    const amt = Number.isFinite(+o.payout_amount) ? +o.payout_amount : feeForOrder(o, feeRules);
    const paidCls = o.payout_paid === true ? ' status-payout-paid' : '';
    const paidIcon = o.payout_paid === true ? ' <i class="fas fa-check"></i>' : '';
    const partner = staff.find(s => s.uid === o.delivery_staff_id);
    const partnerLabel = partner ? ` · ${escapeHtml(partner.name)}` : '';
    return `<span class="status-pill status-payout${paidCls}" title="Courier payout${partner ? ' · ' + partner.name : ''}"><i class="fas fa-motorcycle"></i> ₹${amt}${partnerLabel}${paidIcon}</span>`;
  })();

  // Friendlier status labels — "out for delivery" overflows the pill on
  // narrow screens, so abbreviate it for the summary chip. Status dropdown
  // (below) keeps the longer, more descriptive form.
  const STATUS_LABEL = {
    new: 'new',
    assigned: 'assigned',
    out_for_delivery: 'on the way',
    delivered: 'delivered',
    cancelled: 'cancelled',
    fake: 'fake',
  };
  const STATUS_DROPDOWN_LABEL = {
    new: 'new',
    assigned: 'assigned',
    out_for_delivery: 'out for delivery',
    delivered: 'delivered',
    cancelled: 'cancelled',
    fake: 'fake',
  };

  const etaLine = o.eta
    ? `<div class="ec-meta"><i class="fas fa-clock"></i> ETA: ${formatEta(o.eta)}</div>`
    : '';

  // datetime-local needs local-ISO format `YYYY-MM-DDTHH:MM` (no seconds, no Z).
  // If we have an existing ETA, pre-fill it adjusted for the user's local TZ.
  function toLocalInputValue(date) {
    const pad = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth()+1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  const etaInputValue = o.eta?.toDate ? toLocalInputValue(o.eta.toDate()) : '';

  card.innerHTML = `
    <summary class="order-summary">
      <div class="order-summary-main">
        <div class="ec-title">
          <span class="restaurant-name" title="${escapeAttr(o.restaurant_name || o.restaurant_id || '?')}">${escapeHtml(truncateName(o.restaurant_name || o.restaurant_id || '?'))}</span>
          <span class="order-total">${fmtINR(netRevenue(o))}${Number(o.discount) > 0 ? `<span class="order-total-orig">₹${o.total}</span>` : ''}</span>
        </div>
        <div class="ec-meta">${created.toLocaleString('en-IN')} · ${(o.items||[]).length} item${(o.items||[]).length === 1 ? '' : 's'}${o.place ? ' · ' + escapeHtml(o.place) : ''}</div>
        ${etaLine}
      </div>
      <div class="order-summary-side">
        ${isFake ? '<span class="status-pill status-fake">FAKE</span>' : ''}
        <span class="status-pill status-${status}">${STATUS_LABEL[status] || status.replace('_', ' ')}</span>
        ${paymentBadge}
        ${payoutChip}
        ${ackChips}
        <i class="fas fa-chevron-down order-chevron" aria-hidden="true"></i>
      </div>
    </summary>

    <div class="order-section">
      <div class="order-section-head order-section-head--row">
        <span><i class="fas fa-list"></i> Items</span>
        <button type="button" class="btn btn-sm btn-outline-success btn-copy-items" data-act="copyItems"
                title="Copy items and open this restaurant's WhatsApp group">
          <i class="fab fa-whatsapp"></i> Send
        </button>
      </div>
      <ul class="order-items">${itemsHtml}</ul>
    </div>

    <div class="order-section">
      <div class="order-section-head"><i class="fas fa-user"></i> Customer &amp; address</div>
      <div class="customer-picker">
        <div class="customer-picker-search">
          <input class="form-control form-control-sm" data-f="custSearch"
                 placeholder="Search by name or phone…"
                 autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"
                 name="bb-custsearch-${o.id}">
          <button type="button" class="btn btn-sm btn-outline-primary" data-act="newCustomer">
            <i class="fas fa-plus"></i> New
          </button>
        </div>
        <div class="customer-picker-results" data-el="results" hidden></div>
        <div class="customer-chip" data-el="chip" hidden>
          <i class="fas fa-user-check"></i>
          <span data-el="chipText"></span>
          <button type="button" class="icon-btn icon-btn--secondary" data-act="editCustomer" title="Edit customer">
            <i class="fas fa-pen"></i>
          </button>
          <button type="button" class="icon-btn icon-btn--secondary" data-act="clearCustomer" title="Change customer">
            <i class="fas fa-times"></i>
          </button>
        </div>
        <div class="customer-fields">
          <input class="form-control form-control-sm" placeholder="Customer name" data-f="name" value="${escapeAttr(effectiveName)}" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" name="bb-cname-${o.id}">
          <input class="form-control form-control-sm" placeholder="Phone (10 digits)" data-f="phone" value="${escapeAttr(cust.phone||'')}" inputmode="tel" maxlength="15" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" name="bb-cphone-${o.id}">
          <textarea class="form-control form-control-sm" placeholder="Delivery address" data-f="address" rows="2" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" name="bb-caddr-${o.id}">${escapeHtml(prefilledAddress)}</textarea>
          <div class="customer-gps" data-el="gpsLine" hidden>
            <i class="fas fa-location-dot"></i>
            <a data-el="mapLink" target="_blank" rel="noopener">Open in Google Maps</a>
          </div>
        </div>
      </div>
    </div>

    <div class="order-section">
      <div class="order-section-head"><i class="fas fa-motorcycle"></i> Dispatch</div>
      <div class="dispatch-grid">
        <label class="field">
          <span class="field-label">Delivery partner</span>
          <select class="form-control form-control-sm" data-f="staff">
            <option value="">— Assign —</option>
            ${staffOptions}
          </select>
        </label>
        <label class="field">
          <span class="field-label">Status</span>
          <select class="form-control form-control-sm" data-f="status">
            ${STATUSES.map(s => `<option value="${s}" ${s===status?'selected':''}>${STATUS_DROPDOWN_LABEL[s] || s.replace(/_/g,' ')}</option>`).join('')}
          </select>
        </label>
        <label class="field">
          <span class="field-label"><i class="fas fa-clock"></i> ETA</span>
          <input class="form-control form-control-sm" type="datetime-local" data-f="eta" value="${etaInputValue}">
          <small class="text-muted">Auto-prefills to the restaurant's configured ETA on first expand.</small>
        </label>
      </div>
      <label class="toggle payout-toggle">
        <input type="checkbox" data-f="payoutApplicable" ${payoutApplicable ? 'checked' : ''}>
        <span class="toggle-track"><span class="toggle-thumb"></span></span>
        <span class="toggle-text">
          <strong class="toggle-on">Partner earns for this order</strong>
          <strong class="toggle-off">No payout for this order</strong>
        </span>
      </label>
      ${(() => {
        const defaultFee = feeForOrder({ ...o, payout_amount: undefined }, feeRules);
        const current = Number.isFinite(+o.payout_amount) ? +o.payout_amount : '';
        const paidChip = o.payout_paid === true
          ? '<span class="payout-paid-chip"><i class="fas fa-check-circle"></i> Paid</span>'
          : '';
        return `
        <div class="payout-amount-row" data-el="payoutAmountRow" ${payoutApplicable ? '' : 'hidden'}>
          <label class="field">
            <span class="field-label"><i class="fas fa-indian-rupee-sign"></i> Courier payout (₹)</span>
            <input class="form-control form-control-sm" type="number" min="0" step="1"
                   data-f="payoutAmount" value="${current}" placeholder="${defaultFee}">
          </label>
          <small class="payout-amount-hint">Default ₹${defaultFee} · blank = use default ${paidChip}</small>
        </div>`;
      })()}
      <div class="extra-charges-row">
        <label class="field">
          <span class="field-label"><i class="fas fa-indian-rupee-sign"></i> Extra charges (₹)</span>
          <input class="form-control form-control-sm" type="number" min="0" step="1"
                 data-f="extraCharges"
                 value="${Number.isFinite(+o.extra_charges) ? +o.extra_charges : ''}"
                 placeholder="0">
        </label>
        <small class="extra-charges-hint">Extra amount collected from customer (e.g. delivery fee). Blank = ₹0.</small>
      </div>
    </div>

    <div class="order-section payment-section">
      <label class="toggle">
        <input type="checkbox" data-f="payment" ${paymentCollected ? 'checked' : ''} ${isNewUnprocessed ? 'disabled' : ''}>
        <span class="toggle-track"><span class="toggle-thumb"></span></span>
        <span class="toggle-text">
          <strong class="toggle-on">Fully paid</strong>
          <strong class="toggle-off">Collect on delivery</strong>
        </span>
      </label>
      ${(() => {
        // Read-only history strip — shown when an order is fully paid but had
        // discount or prepayment recorded. Lets the admin see the financial
        // breakdown at a glance without flipping the toggle.
        const d = Number.isFinite(+o.discount)     ? +o.discount     : 0;
        const p = Number.isFinite(+o.paid_already) ? +o.paid_already : 0;
        if (!paymentCollected || (d <= 0 && p <= 0)) return '';
        const parts = [];
        if (d > 0) parts.push(`Discount ₹${d}`);
        if (p > 0) parts.push(`Prepaid ₹${p}${o.paid_method ? ' via ' + String(o.paid_method).toUpperCase() : ''}`);
        return `<div class="paid-history"><i class="fas fa-receipt"></i> <span>${escapeHtml(parts.join(' · '))}</span></div>`;
      })()}
      <div class="billing-block" data-el="billingBlock" ${paymentCollected ? 'hidden' : ''}>
        <div class="billing-row">
          <span class="billing-label">Cart total</span>
          <span class="billing-value" data-el="billingTotal">₹${Number.isFinite(+o.total) ? +o.total : '?'}</span>
        </div>
        <div class="billing-row">
          <label class="billing-label" for="discount-${o.id}">Discount</label>
          <div class="billing-input">
            <span class="billing-sign">−</span>
            <span class="rupee">₹</span>
            <input class="form-control form-control-sm" id="discount-${o.id}" data-f="discount"
                   type="number" min="0" step="1" inputmode="numeric"
                   value="${Number.isFinite(+o.discount) ? +o.discount : ''}" placeholder="0">
          </div>
        </div>
        <small class="text-success d-block" data-el="offerHint"
               style="margin:-4px 0 6px 4px" hidden>
          <i class="fas fa-gift mr-1"></i><span data-el="offerHintText"></span>
        </small>
        <div class="billing-row">
          <label class="billing-label" for="prepaid-${o.id}">Already paid</label>
          <div class="billing-input">
            <span class="billing-sign">−</span>
            <span class="rupee">₹</span>
            <input class="form-control form-control-sm" id="prepaid-${o.id}" data-f="paidAlready"
                   type="number" min="0" step="1" inputmode="numeric"
                   value="${isNewUnprocessed ? (Number.isFinite(+o.total) ? +o.total : '') : (Number.isFinite(+o.paid_already) ? +o.paid_already : '')}" placeholder="0">
            <select class="form-control form-control-sm billing-method" data-f="paidMethod" aria-label="Prepayment method">
              ${['', 'upi', 'online', 'cash'].map(m => `<option value="${m}" ${(isNewUnprocessed ? 'upi' : (o.paid_method || '')) === m ? 'selected' : ''}>${m ? m.toUpperCase() : 'method'}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="billing-row billing-row--total">
          <label class="billing-label" for="collect-${o.id}">To collect</label>
          <div class="billing-input">
            <span class="rupee">₹</span>
            <input class="form-control form-control-sm" id="collect-${o.id}" data-f="collectAmount"
                   type="number" min="0" step="1" inputmode="numeric"
                   value="${(o.collect_amount != null && Number.isFinite(+o.collect_amount)) ? +o.collect_amount : (Number.isFinite(+o.total) ? +o.total : '')}">
          </div>
        </div>
        <small class="text-muted" data-el="collectHelp">Auto-computed as cart total minus discount and any prepayment. Editable if the partner is collecting a different amount.</small>
        <div class="fully-paid-hint" data-el="fullyPaidHint" hidden>
          <i class="fas fa-circle-check"></i>
          <span>Nothing to collect at the door — this order will be saved as <strong>Fully paid</strong>. Discount &amp; prepayment stay on record.</span>
        </div>
      </div>
    </div>

    ${(status === 'new' || status === 'assigned' || status === 'out_for_delivery') ? `
    <div class="order-section order-section--note">
      <details class="admin-note-details"${o.admin_delivery_note ? ' open' : ''}>
        <summary class="admin-note-summary">
          <i class="fas fa-sticky-note" aria-hidden="true"></i>
          <span>Note to delivery partner</span>
          ${o.admin_delivery_note ? '<span class="admin-note-badge" aria-label="Note set">1</span>' : ''}
          <i class="fas fa-chevron-down admin-note-chevron" aria-hidden="true"></i>
        </summary>
        <textarea class="form-control form-control-sm admin-note-input"
                  data-f="adminNote"
                  rows="2"
                  maxlength="500"
                  placeholder="e.g. Call before entering gate · Hand to Mrs. Sahoo only · Collect empty tiffin"
        >${escapeHtml(o.admin_delivery_note || '')}</textarea>
        <small class="text-muted">Visible to the delivery partner on their order card.</small>
      </details>
    </div>` : ''}

    <div class="ec-actions order-actions">
      ${cust.phone && status !== 'delivered' && status !== 'cancelled' && !isFake ? `
      <button class="btn btn-sm btn-outline-primary mr-auto" data-act="notifyEta" title="Send ETA greeting on WhatsApp">
        <i class="fab fa-whatsapp mr-1"></i> Notify ETA
      </button>` : ''}
      ${canGeneratePayLink && !paymentCollected && !isFake && status !== 'cancelled' ? `
      <button class="btn btn-sm btn-outline-primary" data-act="generatePayLink" title="Generate a 5-min UPI payment link and send on WhatsApp" ${isValidPhone(cust.phone) ? '' : 'hidden'}>
        <i class="fas fa-link mr-1"></i> Pay link
      </button>` : ''}
      ${status === 'delivered' && cust.phone ? `
      <button class="btn btn-sm btn-outline-success mr-auto" data-act="thankYou" title="Send thank-you coupon on WhatsApp">
        <i class="fab fa-whatsapp mr-1"></i> Thank You
      </button>` : ''}
      ${canDeleteOrder ? `<button class="btn btn-sm btn-outline-danger" data-act="deleteOrder" title="Delete order permanently">
        <i class="fas fa-trash-alt mr-1"></i> Delete
      </button>` : ''}
      <button class="btn btn-sm ${isFake ? 'btn-warning' : 'btn-outline-danger'}" data-act="toggleFake">
        <i class="fas fa-triangle-exclamation mr-1"></i>${isFake ? 'Unmark fake' : 'Flag as fake'}
      </button>
      <button class="btn btn-sm btn-primary" data-act="save"><i class="fas fa-save mr-1"></i> Save</button>
    </div>
  `;

  // ── Billing block: live recompute "To collect" from total − discount − prepaid ──
  // Admin can manually override the auto-computed value; once they do, the
  // auto-recompute stops touching that field for this session (sticky override).
  const paymentToggle = card.querySelector('[data-f="payment"]');
  const billingBox    = card.querySelector('[data-el="billingBlock"]');

  // ── ETA prefill on first expand ───────────────────────────────────────
  // ETA is never auto-written to Firestore on assign. When the admin expands
  // a card that has no ETA and no typed value, pre-fill the datetime-local
  // input with now + the restaurant's configured etaMinutes (falling back to
  // ETA_MINUTES_PREFILL_ON_EXPAND) so they can accept-as-is or fine-tune.
  const etaInput = card.querySelector('[data-f="eta"]');
  if (etaInput) {
    card.addEventListener('toggle', async () => {
      if (!card.open) return;
      if (etaInput.value) return;         // admin already typed something
      if (o.eta?.toDate) return;          // order already has a stored ETA
      const restaurantEta = await loadRestaurantEtaMinutes(o.restaurant_id);
      // Re-check guards post-await — admin may have typed, or ETA may have been saved.
      if (etaInput.value) return;
      if (o.eta?.toDate) return;
      const mins = Number.isFinite(restaurantEta) && restaurantEta > 0
        ? restaurantEta
        : ETA_MINUTES_PREFILL_ON_EXPAND;
      etaInput.value = toLocalInputValue(new Date(Date.now() + mins * 60 * 1000));
    });
  }

  // Show/hide the manual courier-payout input in lockstep with the
  // "Partner earns for this order" toggle so it can't be edited when the
  // order is excluded from payout.
  const payoutApplicableToggle = card.querySelector('[data-f="payoutApplicable"]');
  const payoutAmountRow = card.querySelector('[data-el="payoutAmountRow"]');
  if (payoutApplicableToggle && payoutAmountRow) {
    payoutApplicableToggle.addEventListener('change', () => {
      payoutAmountRow.hidden = !payoutApplicableToggle.checked;
    });
  }
  const discountInput = card.querySelector('[data-f="discount"]');
  const prepaidInput  = card.querySelector('[data-f="paidAlready"]');
  const methodSelect  = card.querySelector('[data-f="paidMethod"]');
  const collectInput  = card.querySelector('[data-f="collectAmount"]');

  const orderTotal = Number.isFinite(+o.total) ? +o.total : 0;

  // Treat the initial collect_amount as "user override" only if it doesn't
  // match the computed value — otherwise let the live recompute drive it.
  function computeCollect() {
    const d = parseFloat(discountInput.value) || 0;
    const p = parseFloat(prepaidInput.value)  || 0;
    return Math.max(0, orderTotal - d - p);
  }
  let collectOverridden = (() => {
    // Strict null check: a stored `collect_amount: null` (from a prior "Fully paid"
     // save) must NOT be treated as the admin having overridden the value — it's
     // an absence of override, so live recompute should drive the field.
    if (o.collect_amount == null || !Number.isFinite(+o.collect_amount)) return false;
    return Math.abs((+o.collect_amount) - computeCollect()) > 0.001;
  })();
  const fullyPaidHint = card.querySelector('[data-el="fullyPaidHint"]');
  const collectHelp   = card.querySelector('[data-el="collectHelp"]');
  function reflectFullyPaidHint() {
    const n = parseFloat(collectInput.value);
    const isZero = Number.isFinite(n) && n === 0;
    if (fullyPaidHint) fullyPaidHint.hidden = !isZero;
    if (collectHelp)   collectHelp.hidden   = isZero;
  }
  function recomputeCollect() {
    if (!collectOverridden) collectInput.value = computeCollect();
    reflectFullyPaidHint();
  }
  discountInput.addEventListener('input', () => {
    // Admin-typed value — release the auto-fill lock so customer changes
    // no longer auto-overwrite or auto-clear this field.
    if (autoFilledDiscount != null && discountInput.value !== String(autoFilledDiscount)) {
      autoFilledDiscount = null;
    }
    // Mark the field as admin-touched so refreshOfferHint() never
    // auto-refills it for this customer — including the case where the
    // admin clears the value to empty/0 to waive the offer on this order.
    discountDirty = true;
    recomputeCollect();
  });
  prepaidInput .addEventListener('input', recomputeCollect);
  collectInput .addEventListener('input', () => { collectOverridden = true; reflectFullyPaidHint(); });
  // Initial paint of the hint state.
  reflectFullyPaidHint();
  // Sync "To collect" with current discount/prepaid on first render so new orders
  // (prepaid = total → collect = 0) don't show the stale full-total placeholder.
  recomputeCollect();

  paymentToggle.addEventListener('change', () => {
    const collected = paymentToggle.checked;
    billingBox.hidden = collected;
    if (!collected) {
      // Re-entering collect-on-delivery: re-derive from current discount/prepaid
      // unless the admin has set their own override during this edit session.
      if (!collectOverridden) collectInput.value = computeCollect();
    }
  });

  // Auto-normalise phone on blur/paste so the visible value matches what's saved.
  const phoneInput = card.querySelector('[data-f="phone"]');
  const normPhone = () => { const n = normalisePhone(phoneInput.value); if (n !== phoneInput.value) phoneInput.value = n; };
  phoneInput.addEventListener('blur', () => { normPhone(); refreshOfferHint(phoneInput.value); });
  phoneInput.addEventListener('input', () => refreshOfferHint(phoneInput.value));
  // Intercept paste directly so +91/spaces/dashes are stripped before the value
  // lands in the field — avoids maxlength truncation of formatted numbers.
  phoneInput.addEventListener('paste', e => {
    e.preventDefault();
    const raw = (e.clipboardData || window.clipboardData).getData('text/plain');
    phoneInput.value = normalisePhone(raw);
    phoneInput.dispatchEvent(new Event('input', { bubbles: true }));
    refreshOfferHint(phoneInput.value);
  });

  // ── Customer picker wiring ────────────────────────────────────────────
  const nameInput = card.querySelector('[data-f="name"]');
  const addrInput = card.querySelector('[data-f="address"]');

  // Auto-populate "Extra charges" from the customer-name suffix. Convention:
  // the admin appends `+ <amount>` after the closing parenthesis in the name
  // to encode a per-order extra (packing, delivery, courier top-up, etc.),
  // e.g. `BB 45 (Miralin) + 20`. Whenever the name changes we re-parse and
  // keep the extra-charges field in sync. If the suffix is absent we leave
  // the extra field alone so the admin can still edit it manually.
  const extraChargesInput = card.querySelector('[data-f="extraCharges"]');
  function parseExtraFromName(name) {
    if (!name) return null;
    const m = String(name).match(/\)\s*\+\s*(\d+(?:\.\d+)?)\s*$/);
    if (!m) return null;
    const n = parseFloat(m[1]);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  // Honour a manual override: once the admin types into the extra-charges
  // field themselves, stop auto-syncing from the name suffix. The sync below
  // dispatches a synthetic 'input' event (isTrusted === false) — those don't
  // count as manual edits.
  // Also treat any already-saved extra_charges value (even 0) as a prior
  // manual decision — so reopening/expanding a saved order never silently
  // overwrites what the admin committed with the name-suffix value.
  let extraManuallyEdited = Number.isFinite(+o.extra_charges);
  if (extraChargesInput) {
    extraChargesInput.addEventListener('input', (e) => {
      if (e.isTrusted) extraManuallyEdited = true;
    });
  }
  function syncExtraFromName() {
    if (!extraChargesInput) return;
    if (extraManuallyEdited) return; // respect admin's manual value
    const extra = parseExtraFromName(nameInput.value);
    if (extra === null) return; // no suffix → don't touch what the admin may have typed
    const current = parseFloat(extraChargesInput.value);
    if (current === extra) return;
    extraChargesInput.value = extra;
    extraChargesInput.dispatchEvent(new Event('input', { bubbles: true }));
  }
  nameInput.addEventListener('input', syncExtraFromName);
  nameInput.addEventListener('change', syncExtraFromName);
  // Initial pass — pick up a pre-existing suffix on saved orders without
  // waiting for the admin to edit the field.
  syncExtraFromName();
  const searchInput = card.querySelector('[data-f="custSearch"]');
  const resultsEl = card.querySelector('[data-el="results"]');
  const chipEl = card.querySelector('[data-el="chip"]');
  const chipTextEl = card.querySelector('[data-el="chipText"]');
  const gpsLineEl = card.querySelector('[data-el="gpsLine"]');
  const mapLinkEl = card.querySelector('[data-el="mapLink"]');
  // Track the currently-selected customer's GPS (separate from the form
  // inputs, which only hold name/phone/address). Updated when the admin
  // picks an existing customer or creates a new one with GPS.
  let selectedGps = null;

  function showGps(gps) {
    if (gps && Number.isFinite(gps.lat) && Number.isFinite(gps.lng)) {
      selectedGps = { lat: gps.lat, lng: gps.lng };
      mapLinkEl.href = `https://www.google.com/maps?q=${gps.lat},${gps.lng}`;
      mapLinkEl.textContent = `Open in Maps (${gps.lat.toFixed(5)}, ${gps.lng.toFixed(5)})`;
      gpsLineEl.hidden = false;
    } else {
      selectedGps = null;
      gpsLineEl.hidden = true;
    }
  }

  // Live-updating eligibility hint under the discount input. Reads from the
  // in-memory customers map keyed by phone — re-runs whenever the customer
  // changes (picker, manual phone edit, clear, save mirror). Also auto-
  // populates the discount input with the eligible amount so admin can
  // accept-or-override in one tap; `autoFilledDiscount` tracks the value
  // we wrote so we never clobber an admin-typed override and we can clear
  // it again when the customer is changed/cleared.
  const offerHintEl = card.querySelector('[data-el="offerHint"]');
  const offerHintTextEl = card.querySelector('[data-el="offerHintText"]');
  let autoFilledDiscount = null;
  // Sticky flag: once the admin types/clears the discount for the current
  // customer, we stop auto-refilling from active_offer_amount. Reset when
  // the customer is switched or cleared.
  let discountDirty = false;
  function refreshOfferHint(rawPhone) {
    const phone = normalisePhone(rawPhone || '');
    const c = phone ? customers.get(phone) : null;
    const amt = Number(c && c.active_offer_amount);
    const until = String((c && c.active_offer_valid_until) || '');
    const hasValid = Number.isFinite(amt) && amt > 0 && /^\d{4}-\d{2}-\d{2}$/.test(until);
    let expired = false;
    if (hasValid) {
      const t = new Date(); t.setHours(0,0,0,0);
      const todayStr = `${t.getFullYear()}-${String(t.getMonth()+1).padStart(2,'0')}-${String(t.getDate()).padStart(2,'0')}`;
      expired = until < todayStr;
    }
    if (!hasValid || expired) {
      offerHintEl.hidden = true;
      // Roll back any previous auto-fill so leftover ₹ from a prior pick
      // doesn't stick when the customer changes to one without an offer.
      if (autoFilledDiscount != null && discountInput.value === String(autoFilledDiscount)) {
        discountInput.value = '';
        recomputeCollect();
      }
      autoFilledDiscount = null;
      return;
    }
    const d = new Date(until + 'T00:00:00');
    const expiryLabel = `${d.getDate()} ${d.toLocaleDateString('en-IN', { month: 'short' })}`;
    offerHintTextEl.textContent = ` Eligible: ₹${amt} (expires ${expiryLabel})`;
    offerHintEl.hidden = false;
    // Auto-fill the discount input only when it's empty or still showing
    // a previous auto-fill — never overwrite an admin-typed value, and
    // never re-fill after the admin has deliberately cleared it.
    const cur = discountInput.value;
    const autoFillable = !discountDirty && (cur === '' || cur === '0' || (autoFilledDiscount != null && cur === String(autoFilledDiscount)));
    if (autoFillable) {
      discountInput.value = String(amt);
      autoFilledDiscount = amt;
      recomputeCollect();
    }
  }

  function applyCustomer(c) {
    // Picking a different customer resets the discount-touched flag so the
    // new customer's active_offer_amount can auto-fill cleanly.
    discountDirty = false;
    nameInput.value = c.name || '';
    // Dispatch 'input' so listeners that track the name field (e.g. the
    // extra-charges auto-parse) pick up programmatic sets too.
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    phoneInput.value = c.phone || '';
    // Dispatch 'input' so listeners that track the phone field (e.g. the
    // Pay-link button's live visibility toggle) pick up programmatic sets too.
    phoneInput.dispatchEvent(new Event('input', { bubbles: true }));
    addrInput.value = c.address || '';
    chipTextEl.textContent = chipLabel(c.name, c.phone);
    chipEl.hidden = false;
    searchInput.value = '';
    resultsEl.hidden = true;
    resultsEl.innerHTML = '';
    showGps(c.gps);
    refreshOfferHint(c.phone);
  }

  function clearChip() {
    chipEl.hidden = true;
    chipTextEl.textContent = '';
    showGps(null);
    refreshOfferHint('');
  }

  // If the order already has a phone and that customer exists in our map,
  // hydrate the chip + GPS so the admin sees who's attached. Fall back to
  // GPS embedded on the order doc itself (denormalised) if the customer
  // record hasn't been loaded for some reason.
  if (cust.phone && customers.has(cust.phone)) {
    showGps(customers.get(cust.phone).gps || cust.gps);
    chipTextEl.textContent = chipLabel(cust.name || customers.get(cust.phone).name, cust.phone);
    chipEl.hidden = false;
  } else if (cust.gps) {
    showGps(cust.gps);
  }
  // Initial hint for whatever phone is already on the card.
  refreshOfferHint(cust.phone);

  searchInput.addEventListener('input', () => {
    const matches = searchCustomers(customers, searchInput.value);
    if (!matches.length) {
      resultsEl.hidden = true;
      resultsEl.innerHTML = '';
      return;
    }
    resultsEl.innerHTML = matches.map(c => `
      <button type="button" class="customer-result" data-phone="${escapeAttr(c.phone)}">
        <strong>${escapeHtml(c.name || '—')}</strong>
        <span class="text-muted">· ${escapeHtml(c.phone)}</span>
        <div class="text-muted small">${escapeHtml((c.address || '').slice(0, 60))}</div>
      </button>
    `).join('');
    resultsEl.hidden = false;
  });

  resultsEl.addEventListener('click', e => {
    const btn = e.target.closest('.customer-result');
    if (!btn) return;
    const c = customers.get(btn.dataset.phone);
    if (c) applyCustomer(c);
  });

  document.addEventListener('click', e => {
    if (!card.contains(e.target)) { resultsEl.hidden = true; }
  });

  card.querySelector('[data-act="newCustomer"]').addEventListener('click', async () => {
    // Auto-suggest next BB N name based on highest existing BB-prefixed contact.
    const bbRe = /^BB\s+(\d+)/i;
    let nextBb = 1;
    for (const c of customers.values()) {
      const m = (c.name || '').match(bbRe);
      if (m) { const n = parseInt(m[1], 10); if (n >= nextBb) nextBb = n + 1; }
    }
    const saved = await openCustomerModal(db, null, { name: `BB ${nextBb}` });
    if (saved) {
      customers.set(saved.phone, saved);
      applyCustomer(saved);
    }
  });

  card.querySelector('[data-act="editCustomer"]').addEventListener('click', async () => {
    const phone = normalisePhone(phoneInput.value);
    const existing = customers.get(phone) || { name: nameInput.value, phone, address: addrInput.value };
    const saved = await openCustomerModal(db, existing);
    if (saved) {
      customers.set(saved.phone, saved);
      applyCustomer(saved);
    }
  });

  card.querySelector('[data-act="clearCustomer"]').addEventListener('click', () => {
    discountDirty = false;
    nameInput.value = '';
    phoneInput.value = '';
    phoneInput.dispatchEvent(new Event('input', { bubbles: true }));
    addrInput.value = '';
    clearChip();
    searchInput.focus();
  });

  // Copy items in a restaurant-friendly plain-text format so admins can paste
  // straight into the partner's WhatsApp/phone. Quantity is placed at the end
  // of every item line, wrapped in WhatsApp bold (*×N*), so restaurants stop
  // missing counts when they read down a long list. Format:
  //   <Restaurant name>
  //   Order time: …
  //
  //   Items:
  //   • Chicken Biryani  →  *×2*
  //   • Paneer Butter Masala  →  *×1*
  card.querySelector('[data-act="copyItems"]').addEventListener('click', (ev) => {
    const btn = ev.currentTarget;
    const items = o.items || [];
    if (!items.length) {
      Swal.fire({ icon: 'info', title: 'No items', text: 'This order has no items to send.', confirmButtonColor: '#FF6B35' });
      return;
    }
    const lines = [];
    if (o.restaurant_name || o.restaurant_id) lines.push(String(o.restaurant_name || o.restaurant_id));
    const orderTime = created.toLocaleString('en-IN', {
      day: '2-digit', month: 'short', year: 'numeric',
      hour: '2-digit', minute: '2-digit', hour12: true,
    });
    lines.push(`Order time: ${orderTime}`);
    lines.push('');
    lines.push('Items:');
    items.forEach(i => {
      const qty = Number.isFinite(+i.qty) && +i.qty > 0 ? +i.qty : 1;
      lines.push(`• ${i.name}  →  *×${qty}*`);
    });
    const text = lines.join('\n');

    // Copy synchronously via execCommand BEFORE navigating — the modern
    // navigator.clipboard.writeText is async and loses the race with
    // window.location.href on most mobile browsers, which is why the
    // group was opening with an empty clipboard. execCommand is deprecated
    // but every WhatsApp-capable browser still honours it when invoked
    // inside a direct click handler.
    const copySync = (t) => {
      const ta = document.createElement('textarea');
      ta.value = t;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed'; ta.style.top = '0'; ta.style.left = '0';
      ta.style.width = '1px'; ta.style.height = '1px';
      ta.style.opacity = '0'; ta.style.pointerEvents = 'none';
      document.body.appendChild(ta);
      ta.focus(); ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      return ok;
    };
    const copied = copySync(text);
    // Also fire the modern API as a secondary — harmless if it races, but
    // on desktop Chrome the clipboard permission model prefers it.
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).catch(() => {});
      }
    } catch (e) {}

    const groupUrl = partnerGroupUrlFor(o);
    if (!groupUrl) {
      // No group configured for this restaurant — fall back to copy-only with
      // a clear note so admin knows to set the URL in the partner form.
      const original = btn.innerHTML;
      btn.innerHTML = '<i class="fas fa-check"></i> Copied';
      btn.disabled = true;
      setTimeout(() => { btn.innerHTML = original; btn.disabled = false; }, 1500);
      Swal.fire({
        icon: 'info',
        title: 'No WhatsApp group linked',
        html: 'Items copied — but this restaurant has no WhatsApp group URL in the Partners form. Add it there so one tap opens the group next time.',
        confirmButtonColor: '#FF6B35',
      });
      return;
    }
    if (!copied) console.warn('[orders] clipboard copy failed — group will open but admin may need to retry.');
    window.location.href = groupUrl;
  });

  // Notify ETA — WhatsApp greeting with the customer's name and an estimated
  // delivery time = "now + offset minutes" (default 45). Admin can adjust the
  // offset in the dialog before sending.
  const notifyEtaBtnEl = card.querySelector('[data-act="notifyEta"]');
  if (notifyEtaBtnEl) {
    notifyEtaBtnEl.addEventListener('click', async () => {
      const rawName = o.customer?.name || '';
      const prettyName = (() => {
        const s = String(rawName).trim();
        if (!s) return '';
        if (!/^bb/i.test(s)) return s;
        const m = s.match(/\(([^)]+)\)/);
        return (m && m[1].trim()) ? m[1].trim() : '';
      })();

      const formatEtaTime = (mins) => {
        const t = new Date(Date.now() + Number(mins) * 60000);
        return t.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });
      };
      const buildMsg = (mins) => {
        const etaLabel = formatEtaTime(mins);
        const greeting = prettyName ? `ନମସ୍କାର ${prettyName} !` : 'ନମସ୍କାର !';
        return [
          greeting,
          `ଆପଣଙ୍କ order ପ୍ରାୟ *${etaLabel}* ସୁଦ୍ଧା ପହଞ୍ଚିଯିବ ।`,
          `କୌଣସି ପ୍ରଶ୍ନ ଥିଲେ ଏହି number ରେ reply କରନ୍ତୁ ।`,
          `_Team BankiBites :)_`,
        ].join('\n\n');
      };

      // Default ETA minutes come from the restaurant's own <folder>/restaurant.js
      // (etaMinutes key). Falls back to 45 when the file/value isn't reachable.
      const restaurantEta = await loadRestaurantEtaMinutes(o.restaurant_id);
      const DEFAULT_MINS = Number.isFinite(restaurantEta) && restaurantEta > 0 ? restaurantEta : 45;
      const res = await Swal.fire({
        title: `<i class="fab fa-whatsapp mr-1" style="color:#25d366"></i> Notify ETA${prettyName ? ' — ' + prettyName : ''}`,
        html: `
          <div class="text-left">
            <div class="form-group">
              <label style="font-size:0.82rem;font-weight:600">Minutes from now</label>
              <input class="form-control" id="etaMins" type="number" min="1" step="1" value="${DEFAULT_MINS}">
              <small class="text-muted" id="etaTimePreview" style="font-size:0.75rem"></small>
            </div>
            <div class="form-group mb-0">
              <label style="font-size:0.82rem;font-weight:600">Message preview</label>
              <textarea id="etaPreview" class="form-control" rows="5"
                style="font-size:0.82rem;resize:none;background:var(--surface-soft)" readonly></textarea>
            </div>
          </div>`,
        confirmButtonText: '<i class="fab fa-whatsapp mr-1"></i> Open WhatsApp',
        confirmButtonColor: '#25d366',
        showCancelButton: true,
        width: 460,
        didOpen: () => {
          const minsEl = document.getElementById('etaMins');
          const prevEl = document.getElementById('etaPreview');
          const timeEl = document.getElementById('etaTimePreview');
          const refresh = () => {
            const m = Math.max(1, parseInt(minsEl.value, 10) || DEFAULT_MINS);
            prevEl.value = buildMsg(m);
            timeEl.textContent = `Estimated delivery: ${formatEtaTime(m)}`;
          };
          minsEl.addEventListener('input', refresh);
          refresh();
        },
        preConfirm: () => {
          const mins = Math.max(1, parseInt(document.getElementById('etaMins').value, 10) || DEFAULT_MINS);
          return { mins };
        },
      });

      if (!res.isConfirmed) return;
      const { mins } = res.value;
      const msg = buildMsg(mins);
      const phone = normalisePhone(o.customer?.phone || '');
      if (!phone) {
        Swal.fire({ icon: 'warning', title: 'No phone', text: 'This order has no customer phone number.', confirmButtonColor: '#FF6B35' });
        return;
      }
      // Persist a partner-facing ETA that lands the delivery partner at the
      // restaurant / doorstep 10 min BEFORE the time we just promised the
      // customer. Fire-and-forget so the WhatsApp redirect isn't blocked
      // if the write is slow. Clamp to at least 1 min from now so we don't
      // stamp a past time when admin picks a very short customer ETA (e.g.
      // 5 min → partner ETA would go negative).
      try {
        const partnerMins = Math.max(1, mins - 10);
        const partnerEtaMs = Date.now() + partnerMins * 60000;
        updateDoc(doc(db, COL.ORDERS, o.id), {
          eta: Timestamp.fromMillis(partnerEtaMs),
        }).catch(err => console.warn('[orders] partner ETA write failed:', err.message));
      } catch (err) {
        console.warn('[orders] partner ETA compute failed:', err.message);
      }
      const waUrl = 'https://wa.me/91' + phone + '?text=' + encodeURIComponent(msg);
      try { navigator.clipboard && navigator.clipboard.writeText(msg).catch(() => {}); } catch (e) {}
      try { window.location.href = waUrl; return; } catch (e) {}
      try { window.location.assign(waUrl); return; } catch (e) {}
      try { window.open(waUrl, '_self'); return; } catch (e) {}
      try { window.open(waUrl, '_blank'); return; } catch (e) {}
    });
  }

  const payLinkBtnEl = card.querySelector('[data-act="generatePayLink"]');
  if (payLinkBtnEl) {
    // Reveal the Pay link button the moment a valid 10-digit phone is in the
    // form (saved or just typed), and hide it again if the admin clears/edits
    // the number back to something invalid.
    const phoneInputEl = card.querySelector('[data-f="phone"]');
    if (phoneInputEl) {
      const syncPayBtnVisibility = () => {
        payLinkBtnEl.hidden = !isValidPhone(phoneInputEl.value);
      };
      phoneInputEl.addEventListener('input', syncPayBtnVisibility);
      phoneInputEl.addEventListener('change', syncPayBtnVisibility);
    }


    payLinkBtnEl.addEventListener('click', async () => {
      // Discount: live input beats saved value; used both for the URL coupon
      // and (when present) as the source of "base amount = cart total" so the
      // pay page can show the pre-discount amount with the offer as opt-in.
      const liveDiscount = parseFloat(card.querySelector('[data-f="discount"]')?.value);
      const savedDiscount = Number.isFinite(+o.discount) ? +o.discount : 0;
      let discount = Math.max(0, Number.isFinite(liveDiscount) && liveDiscount >= 0 ? liveDiscount : savedDiscount);

      // Admin-configured minimum cart value for surfacing a discount. Read from
      // bankibites_meta/discount_config. If the order's raw total is below this
      // threshold, strip the discount so no offer is shown to the customer.
      let minOrderValue = 0;
      try {
        const cfgSnap = await getDoc(doc(db, COL.META, 'discount_config'));
        if (cfgSnap.exists()) {
          const mv = +cfgSnap.data()?.min_order_value;
          if (Number.isFinite(mv) && mv > 0) minOrderValue = mv;
        }
      } catch (e) {
        console.warn('[orders] discount_config fetch failed:', e.message);
      }
      const cartTotal = Number.isFinite(+o.total) ? +o.total : 0;
      if (discount > 0 && minOrderValue > 0 && cartTotal < minOrderValue) {
        discount = 0;
      }

      // Amount: when a discount is on the order, surface the cart total so the
      // customer sees the discount applied as an opt-in offer. Otherwise fall
      // back to the live "To collect" field → saved collect_amount → o.total.
      const fallbackTotal = Number.isFinite(+o.total) ? +o.total : NaN;
      let amount;
      if (discount > 0 && Number.isFinite(fallbackTotal) && fallbackTotal > 0) {
        amount = fallbackTotal;
      } else {
        const liveCollect = parseFloat(card.querySelector('[data-f="collectAmount"]')?.value);
        const savedCollect = Number.isFinite(+o.collect_amount) ? +o.collect_amount : NaN;
        amount = Number.isFinite(liveCollect) && liveCollect > 0
          ? liveCollect
          : (Number.isFinite(savedCollect) && savedCollect > 0 ? savedCollect : fallbackTotal);
      }

      // Extra charges (delivery fee, packing, etc.) live on their own order
      // field and never flow through the "To collect" computation. Add them on
      // top so the pay link matches what the customer actually owes at the door.
      const liveExtra = parseFloat(card.querySelector('[data-f="extraCharges"]')?.value);
      const savedExtra = Number.isFinite(+o.extra_charges) ? +o.extra_charges : 0;
      const extraCharges = Math.max(0, Number.isFinite(liveExtra) && liveExtra >= 0 ? liveExtra : savedExtra);
      if (extraCharges > 0 && Number.isFinite(amount)) {
        amount = +(amount + extraCharges).toFixed(2);
      }

      if (!(Number.isFinite(amount) && amount > 0)) {
        Swal.fire({ icon: 'warning', title: 'No amount', text: 'This order has no payable amount set.', confirmButtonColor: '#FF6B35' });
        return;
      }

      // Phone: prefer the phone input currently on the card (admin may have typed
      // it without saving yet), fall back to the stored customer phone. Only
      // prompt when neither yields a valid 10-digit number.
      const livePhone = normalisePhone(card.querySelector('[data-f="phone"]')?.value || '');
      const savedPhone = normalisePhone(o.customer?.phone || '');
      let phone = /^\d{10}$/.test(livePhone) ? livePhone : savedPhone;
      if (!/^\d{10}$/.test(phone)) {
        const res = await Swal.fire({
          title: '<i class="fab fa-whatsapp mr-1" style="color:#25d366"></i> Customer WhatsApp number',
          input: 'tel',
          inputLabel: 'No phone on this order yet',
          inputPlaceholder: '10-digit mobile number',
          inputAttributes: { inputmode: 'tel', maxlength: 15, autocomplete: 'off' },
          confirmButtonText: 'Continue',
          confirmButtonColor: '#25d366',
          showCancelButton: true,
          inputValidator: (v) => {
            const n = normalisePhone(v);
            if (!/^\d{10}$/.test(n)) return 'Enter a valid 10-digit Indian mobile';
            return null;
          },
        });
        if (!res.isConfirmed) return;
        phone = normalisePhone(res.value);
      }

      const PAY_LINK_EXPIRY_SECONDS = 300;
      const exp = Math.floor(Date.now() / 1000) + PAY_LINK_EXPIRY_SECONDS;
      const tokenPayload = {
        o: o.id,
        a: +amount.toFixed(2),
        e: exp,
      };
      if (discount > 0 && discount < amount) {
        tokenPayload.d = +discount.toFixed(2);
      }
      const payUrl = `${location.origin}/banki-bites/pay.html?t=${encodePayToken(tokenPayload)}`;

      // Final confirmation — show the admin exactly what's about to be encoded
      // into the link (amount, breakdown, discount) and which number it's being
      // sent to, so a wrong value is caught before WhatsApp opens.
      const fmt = (n) => Number.isInteger(n) ? String(n) : n.toFixed(2);
      const effectiveCart = (discount > 0 && Number.isFinite(+o.total) && +o.total > 0) ? +o.total : null;
      const row = (label, value, opts = {}) => {
        const s = opts.strong ? 'font-weight:700;color:' + (opts.color || '#1f1b16') : 'color:' + (opts.color || '#6b7280');
        const top = opts.top ? 'border-top:1px solid #e5e7eb;padding-top:8px;margin-top:4px;' : '';
        return `<div style="display:flex;justify-content:space-between;align-items:baseline;gap:12px;padding:3px 0;${top}">
          <span style="${s};flex:1;min-width:0">${label}</span>
          <span style="${s};white-space:nowrap">${value}</span>
        </div>`;
      };
      const rows = [];
      if (effectiveCart !== null) {
        rows.push(row('Cart total', `₹${fmt(effectiveCart)}`));
        if (extraCharges > 0) rows.push(row('Extra charges', `+ ₹${fmt(extraCharges)}`));
      } else if (extraCharges > 0) {
        rows.push(row('Base', `₹${fmt(amount - extraCharges)}`));
        rows.push(row('Extra charges', `+ ₹${fmt(extraCharges)}`));
      }
      rows.push(row('Amount in link', `₹${fmt(amount)}`, { strong: true, color: '#FF6B35', top: rows.length > 0 }));
      if (tokenPayload.d) {
        rows.push(row('Offer (opt-in)', `− ₹${fmt(tokenPayload.d)}`, { color: '#1fa971' }));
        rows.push(row('If customer applies', `₹${fmt(amount - tokenPayload.d)}`, { color: '#6b7280' }));
      }
      const confirmRes = await Swal.fire({
        title: 'Send payment link?',
        html: `
          <div style="text-align:left;font-size:0.9rem">
            <div style="margin-bottom:12px;padding-bottom:10px;border-bottom:1px solid #e5e7eb">
              <div style="color:#6b7280;font-size:0.72rem;text-transform:uppercase;letter-spacing:.05em">To WhatsApp</div>
              <div style="font-weight:600;word-break:break-all">+91 ${phone}</div>
            </div>
            ${rows.join('')}
          </div>
        `,
        showCancelButton: true,
        confirmButtonText: '<i class="fab fa-whatsapp mr-1"></i> Send',
        confirmButtonColor: '#25d366',
        cancelButtonText: 'Cancel',
        focusCancel: true,
        width: 'min(420px, 92vw)',
      });
      if (!confirmRes.isConfirmed) return;

      const msg = [
        'ନମସ୍କାର !',
        'ଆପଣଙ୍କ order ପାଇଁ secure payment link (valid for 5 minutes) —',
        payUrl,
        'Payment ହେଲା ପରେ screenshot ଏହି WhatsApp number ରେ share କରିଦିଅନ୍ତୁ, ଆମେ confirm କରିଦେବୁ ।',
        '_Team BankiBites_',
      ].join('\n\n');

      const waUrl = 'https://wa.me/91' + phone + '?text=' + encodeURIComponent(msg);
      try { navigator.clipboard && navigator.clipboard.writeText(payUrl).catch(() => {}); } catch (e) {}
      try { window.location.href = waUrl; return; } catch (e) {}
      try { window.location.assign(waUrl); return; } catch (e) {}
      try { window.open(waUrl, '_self'); return; } catch (e) {}
      try { window.open(waUrl, '_blank'); return; } catch (e) {}
    });
  }

  const thankYouBtnEl = card.querySelector('[data-act="thankYou"]');
  if (thankYouBtnEl) {
    thankYouBtnEl.addEventListener('click', async () => {
      function ordSuffix(n) {
        const s = ['th','st','nd','rd'], v = n % 100;
        return n + (s[(v - 20) % 10] || s[v] || s[0]);
      }
      const rawName = o.customer?.name;
      const prettyName = (() => {
        if (!rawName) return '';
        const s = String(rawName).trim();
        if (!/^bb/i.test(s)) return s;
        const m = s.match(/\(([^)]+)\)/);
        return (m && m[1].trim()) ? m[1].trim() : '';
      })();

      function buildMsg(discount, dateStr) {
        const greeting = prettyName ? `ନମସ୍କାର ${prettyName} !` : 'ନମସ୍କାର !';
        const parts = [
          `${greeting} `,
          `ଆଶା କରୁଛୁ ଖାଇବା ଭଲ ଲାଗିଥିବ !`,
          `ଆପଣଙ୍କ taste ଉପରେ feedback ଦିଅନ୍ତୁ ।`,
          `Bill ଆପଣ order କରିଥିବା restaurant ର *Bill* section ରେ ଉପଲବ୍ଧ ।`,
        ];
        // Skip the offer line entirely when admin sets discount to 0 — no
        // "₹0 OFF" message and no expiry date noise. Thank-you stands alone.
        if (Number(discount) > 0 && dateStr) {
          const d = new Date(dateStr + 'T00:00:00');
          const label = `${ordSuffix(d.getDate())} ${d.toLocaleDateString('en-IN', { month: 'long' })} ${d.getFullYear()}`;
          parts.push(
            `ପରବର୍ତ୍ତୀ order ରେ ₹${discount} ନିଜ bill amount ରୁ କମାଇ payment କରିପାରିବେ ।\n` +
            `ବର୍ତ୍ତମାନ ଅଧିକ order ଥିବାରୁ ଆମ side ରୁ offer track କରିବା ସମ୍ଭବ ହେଉନାହିଁ ।\n\n` +
            `Offer Amount: *₹${discount}/-*\n` +
            `Minimum Order Value: *₹200/-* (Excluding delivery charges)\n` +
            `Offer Valid Till: *${label}*`
          );
        }
        parts.push(`Restaurant ର live Offer ଜାଣିବା ପାଇଁ follow କରନ୍ତୁ: https://www.instagram.com/bankibites`);
        parts.push(`_*Team BankiBites :)*_`);
        return parts.join('\n\n');
      }

      const defaultDiscount = Math.max(1, Math.round(netRevenue(o) * 0.10));
      const endDate = new Date();
      endDate.setDate(endDate.getDate() + 7);
      const defaultDateStr = endDate.toISOString().split('T')[0];

      const res = await Swal.fire({
        title: `<i class="fab fa-whatsapp mr-1" style="color:#25d366"></i> Thank You${prettyName ? ' — ' + prettyName : (o.customer?.phone ? ' — ' + o.customer.phone : '')}`,
        html: `
          <div class="text-left">
            <div class="form-row">
              <div class="form-group col-6">
                <label style="font-size:0.82rem;font-weight:600">Discount (₹)</label>
                <input class="form-control" id="tyDiscount" type="number" min="0" step="1" value="${defaultDiscount}">
              </div>
              <div class="form-group col-6">
                <label style="font-size:0.82rem;font-weight:600">Valid until</label>
                <input class="form-control" id="tyDate" type="date" value="${defaultDateStr}">
              </div>
            </div>
            <div class="form-group mb-0">
              <label style="font-size:0.82rem;font-weight:600">Message preview</label>
              <textarea id="tyPreview" class="form-control" rows="5"
                style="font-size:0.82rem;resize:none;background:var(--surface-soft)" readonly></textarea>
            </div>
          </div>`,
        confirmButtonText: '<i class="fas fa-save mr-1"></i> Save Offer',
        confirmButtonColor: '#25d366',
        showCancelButton: true,
        width: 480,
        showLoaderOnConfirm: true,
        allowOutsideClick: () => !Swal.isLoading(),
        didOpen: () => {
          const discEl = document.getElementById('tyDiscount');
          const dateEl = document.getElementById('tyDate');
          const prevEl = document.getElementById('tyPreview');
          const refresh = () => { prevEl.value = buildMsg(parseInt(discEl.value) || 0, dateEl.value || defaultDateStr); };
          discEl.addEventListener('input', refresh);
          dateEl.addEventListener('input', refresh);
          refresh();
        },
        preConfirm: async () => {
          const discount = parseInt(document.getElementById('tyDiscount').value);
          const dateStr  = document.getElementById('tyDate').value;
          if (!Number.isFinite(discount) || discount < 0) { Swal.showValidationMessage('Enter a valid discount amount'); return false; }
          if (discount > 0 && !dateStr) { Swal.showValidationMessage('Pick a valid-until date'); return false; }
          const phone = normalisePhone(o.customer?.phone || '');
          if (phone && discount > 0) {
            try {
              await setActiveOffer(db, phone, { amount: discount, validUntil: dateStr });
            } catch (err) {
              Swal.showValidationMessage('Could not save offer: ' + err.message);
              return false;
            }
          }
          return { discount, dateStr, phone };
        },
      });

      if (!res.isConfirmed) return;
      const { discount, dateStr, phone } = res.value;
      if (phone && discount > 0) {
        const c = customers.get(phone) || { phone };
        c.active_offer_amount = discount;
        c.active_offer_valid_until = dateStr;
        customers.set(phone, c);
      }
      const msg = buildMsg(discount, dateStr);
      const waUrl = 'https://wa.me/91' + phone + '?text=' + encodeURIComponent(msg);

      // Confirm Swal with an explicit "Open WhatsApp" button — the click is
      // the fresh user-gesture mobile browsers need to launch the wa.me
      // deep-link cleanly. Auto-open via location.href after the form save
      // was unreliable (user-gesture window was consumed by preConfirm's
      // await), so we accept a single extra click as the price of reliability.
      try { Swal.close(); } catch (e) {}
      await new Promise(r => setTimeout(r, 80));
      const sendRes = await Swal.fire({
        icon: 'success',
        title: discount > 0 ? 'Offer saved ✓' : 'Ready to send',
        html: '<div style="font-size:.95rem;line-height:1.5;color:#374151">Tap below to send the thank-you on WhatsApp.</div>',
        confirmButtonText: '<i class="fab fa-whatsapp mr-1"></i> Open WhatsApp',
        confirmButtonColor: '#25d366',
        showCancelButton: true,
        cancelButtonText: 'Skip',
        allowOutsideClick: false,
        allowEscapeKey: false,
      });
      if (!sendRes.isConfirmed) return;
      try { navigator.clipboard && navigator.clipboard.writeText(msg).catch(() => {}); } catch (e) {}
      try { window.location.href = waUrl; return; } catch (e) {}
      try { window.location.assign(waUrl); return; } catch (e) {}
      try { window.open(waUrl, '_self'); return; } catch (e) {}
      try { window.open(waUrl, '_blank'); return; } catch (e) {}
    });
  }

  card.querySelector('[data-act="save"]').addEventListener('click', async () => {
    const name = card.querySelector('[data-f="name"]').value.trim();
    const rawPhone = card.querySelector('[data-f="phone"]').value.trim();
    const address = card.querySelector('[data-f="address"]').value.trim();
    const staffId = card.querySelector('[data-f="staff"]').value || null;
    const paymentCollectedNow   = card.querySelector('[data-f="payment"]').checked;
    const payoutApplicableNow   = card.querySelector('[data-f="payoutApplicable"]').checked;
    const payoutAmountRaw       = card.querySelector('[data-f="payoutAmount"]')?.value.trim();
    const payoutAmountManual    = payoutAmountRaw === '' || payoutAmountRaw == null
      ? null
      : Number(payoutAmountRaw);
    const extraChargesRaw       = card.querySelector('[data-f="extraCharges"]')?.value.trim();
    const extraChargesManual    = extraChargesRaw === '' || extraChargesRaw == null
      ? null
      : Number(extraChargesRaw);
    let newStatus = card.querySelector('[data-f="status"]').value;
    if (staffId && newStatus === 'new') newStatus = 'assigned';

    // ── Validation ─────────────────────────────────────────────────────
    if (newStatus !== 'new' && newStatus !== 'cancelled' && newStatus !== 'fake' && !isValidPhone(rawPhone)) {
      Swal.fire({
        icon: 'warning',
        title: 'Phone required',
        text: 'A valid 10-digit customer mobile number is required before moving an order beyond "new".',
      });
      phoneInput.focus();
      return;
    }
    if ((newStatus === 'assigned' || newStatus === 'out_for_delivery') && !staffId) {
      Swal.fire({
        icon: 'warning',
        title: 'Delivery partner required',
        text: 'Assign a delivery partner before marking the order as ' + newStatus.replace('_', ' ') + '.',
      });
      return;
    }
    if (payoutAmountManual !== null && (!Number.isFinite(payoutAmountManual) || payoutAmountManual < 0)) {
      Swal.fire({
        icon: 'warning',
        title: 'Invalid courier payout',
        text: 'Courier payout must be ₹0 or more, or blank to use the default fee.',
      });
      return;
    }
    if (extraChargesManual !== null && (!Number.isFinite(extraChargesManual) || extraChargesManual < 0)) {
      Swal.fire({
        icon: 'warning',
        title: 'Invalid extra charges',
        text: 'Extra charges must be ₹0 or more, or blank.',
      });
      return;
    }

    // Cancellation reason: mandatory whenever an order is being moved into
    // "cancelled" state and does not already carry a recorded reason. This
    // powers the "Cancel reasons" analytics on the dashboard, so we require it
    // up-front instead of trusting the admin to backfill later.
    let cancelReasonNext = o.cancel_reason || null;
    if (newStatus === 'cancelled' && !cancelReasonNext) {
      const REASONS = [
        { value: 'Out Of Stock',   icon: 'fa-box-open',        hint: 'Item ran out at the restaurant' },
        { value: 'Not Interested', icon: 'fa-user-slash',      hint: 'Customer no longer wants the order' },
        { value: 'Extra Charges',  icon: 'fa-indian-rupee-sign', hint: 'Customer refused additional fees' },
        { value: 'Prepay Required', icon: 'fa-money-bill-wave', hint: 'First-time customer refused to prepay (BankiBites disallows COD on first orders)' },
        { value: 'Outer Zone',     icon: 'fa-map-location-dot', hint: 'Delivery address is beyond the 10 km serviceable radius' },
        { value: 'Others',         icon: 'fa-ellipsis',        hint: 'Any other reason' },
      ];
      const tiles = REASONS.map(r => `
        <label class="cancel-reason-tile">
          <input type="radio" name="cancel-reason" value="${r.value}">
          <span class="crt-icon"><i class="fas ${r.icon}"></i></span>
          <span class="crt-body">
            <span class="crt-title">${r.value}</span>
            <span class="crt-hint">${r.hint}</span>
          </span>
          <span class="crt-check" aria-hidden="true"><i class="fas fa-check"></i></span>
        </label>`).join('');

      const reasonRes = await Swal.fire({
        title: 'Why is this order being cancelled?',
        html: `<div class="cancel-reason-list" role="radiogroup" aria-label="Cancellation reason">${tiles}</div>`,
        showCancelButton: true,
        confirmButtonText: 'Confirm',
        cancelButtonText: 'Go back',
        confirmButtonColor: '#dc3545',
        reverseButtons: true,
        focusConfirm: false,
        showCloseButton: true,
        customClass: {
          popup: 'cancel-reason-popup',
          htmlContainer: 'cancel-reason-html',
          confirmButton: 'cancel-reason-confirm',
        },
        didOpen: (popup) => {
          const radios = popup.querySelectorAll('input[name="cancel-reason"]');
          radios.forEach(r => r.addEventListener('change', () => {
            popup.querySelectorAll('.cancel-reason-tile').forEach(tile => {
              tile.classList.toggle('is-selected', tile.contains(r) && r.checked);
            });
          }));
          // Whole tile is tappable — click anywhere selects the radio.
          popup.querySelectorAll('.cancel-reason-tile').forEach(tile => {
            tile.addEventListener('click', () => {
              const input = tile.querySelector('input');
              if (input && !input.checked) {
                input.checked = true;
                input.dispatchEvent(new Event('change', { bubbles: true }));
              }
            });
          });
        },
        preConfirm: () => {
          const picked = document.querySelector('input[name="cancel-reason"]:checked');
          if (!picked) {
            Swal.showValidationMessage('Please pick a reason before cancelling this order.');
            return false;
          }
          return picked.value;
        },
      });
      if (!reasonRes.isConfirmed || !reasonRes.value) return;
      cancelReasonNext = reasonRes.value;
    }

    const phone = normalisePhone(rawPhone);
    // Reflect the normalised value back into the input for the user.
    phoneInput.value = phone;
    phoneInput.dispatchEvent(new Event('input', { bubbles: true }));

    const patch = {
      customer: { name, phone, address },
      delivery_staff_id: staffId,
      status: newStatus,
      payment_collected: paymentCollectedNow,
      payout_applicable: payoutApplicableNow,
      extra_charges: extraChargesManual,
      cancel_reason: newStatus === 'cancelled' ? cancelReasonNext : null,
    };

    const noteEl = card.querySelector('[data-f="adminNote"]');
    if (noteEl) {
      const noteTrim = (noteEl.value || '').trim().slice(0, 500);
      patch.admin_delivery_note = noteTrim || null;
    }

    // Keep `is_fake` aligned with the chosen status so the Mark-as-Fake button
    // and the status dropdown produce identical end-state. Selecting "fake"
    // flags the order; switching away from "fake" clears the flag.
    if (newStatus === 'fake') {
      patch.is_fake = true;
    } else if (o.is_fake) {
      patch.is_fake = false;
    }

    // Persist the billing breakdown only when the toggle says collect-on-delivery.
    // When the admin flips to "fully paid", clear everything so future reads
    // fall back to the order total.
    if (!paymentCollectedNow) {
      const discount = parseFloat(discountInput.value) || 0;
      const prepaid  = parseFloat(prepaidInput.value)  || 0;
      const method   = methodSelect.value || null;
      const collect  = parseFloat(collectInput.value);
      if (!Number.isFinite(collect) || collect < 0) {
        Swal.fire({
          icon: 'warning',
          title: 'Collect amount required',
          text: 'Enter the amount the delivery partner should collect (₹0 if fully prepaid), or flip the toggle to "Fully paid".',
        });
        return;
      }
      if (discount < 0 || prepaid < 0) {
        Swal.fire({ icon: 'warning', title: 'Negative values not allowed', text: 'Discount and prepayment must be ₹0 or more.' });
        return;
      }
      if (prepaid > 0 && !method) {
        Swal.fire({ icon: 'warning', title: 'Pick a payment method', text: 'Select how the prepayment was made (UPI / Online / Cash).' });
        return;
      }
      patch.discount      = discount;
      patch.paid_already  = prepaid;
      patch.paid_method   = prepaid > 0 ? method : null;
      patch.collect_amount = collect;
      // Auto-flip to "Fully paid" when discount + prepayment already covers the
      // full cart, while keeping the discount/prepaid record so revenue charts
      // (netRevenue = total − discount) and reconciliation stay accurate.
      if (collect === 0) patch.payment_collected = true;
    } else {
      patch.discount       = null;
      patch.paid_already   = null;
      patch.paid_method    = null;
      patch.collect_amount = null;
    }
    if (staffId && !o.assigned_at) patch.assigned_at = Timestamp.now();
    // Reassignment (or un-assignment) resets the Approve/Reject state — the
    // new partner hasn't decided yet, and leaving stale chips on screen would
    // mislead the admin into thinking they had.
    if (staffId !== o.delivery_staff_id) {
      if (staffId && o.delivery_staff_id) patch.assigned_at = Timestamp.now(); // bump clock for the new partner
      if (o.partner_approved_at) patch.partner_approved_at = deleteField();
      if (o.partner_rejected_at) patch.partner_rejected_at = deleteField();
    }

    // ETA is admin-controlled: whatever is in the datetime-local input at Save
    // time gets written, and only then. There is no auto-set on assignment or
    // staff-attach anymore — the input is pre-filled to now + 35 min when the
    // card is first expanded (see the `toggle` handler above), so the admin
    // sees a starting value they can accept, edit, or bump via +5/+10 chips.
    const etaInputValue = card.querySelector('[data-f="eta"]').value;
    if (etaInputValue) {
      const ms = new Date(etaInputValue).getTime();
      if (!Number.isNaN(ms)) patch.eta = Timestamp.fromMillis(ms);
    }

    if (newStatus === 'delivered' && !o.delivered_at) patch.delivered_at = Timestamp.now();

    // Courier payout amount:
    //  • If the admin typed an explicit value, that wins (override stays editable
    //    even after payout_paid=true, per current product decision).
    //  • Blank input + first delivered transition → snapshot via feeForOrder().
    //  • Toggling "Partner earns" off clears the stored amount and resets
    //    payout_paid so the order drops out of pending/paid KPIs.
    if (!payoutApplicableNow) {
      patch.payout_amount = null;
      patch.payout_paid = false;
    } else if (payoutAmountManual !== null) {
      patch.payout_amount = payoutAmountManual;
      if (o.payout_paid !== true) patch.payout_paid = false;
    } else if (newStatus === 'delivered' && !Number.isFinite(o.payout_amount)) {
      patch.payout_amount = feeForOrder({ ...o, ...patch }, feeRules);
      if (o.payout_paid !== true) patch.payout_paid = false;
    }

    try {
      window.bbBusy('Saving order…');
      // Attach GPS to the order itself (denormalised) so the delivery partner
      // view can show a Maps link without a second Firestore read.
      if (selectedGps) patch.customer.gps = selectedGps;

      await updateDoc(doc(db, COL.ORDERS, o.id), patch);
      // Fire the notification server. Server owns the "what to fire" decision
      // based on its tracking file — this just hands over the merged order +
      // resolved partner on every save.
      {
        const mergedOrder = { ...o, ...patch, id: o.id };
        const restPhone = partnerPhoneFor(mergedOrder);
        if (restPhone) mergedOrder.restaurant_phone = restPhone;
        const assignedStaff = staff.find(s => s.uid === staffId);
        const partner = assignedStaff
          ? { name: assignedStaff.name || '', phone: assignedStaff.phone || '' }
          : null;
        // The notification server accepts the established `admin` actor for
        // all admin-console writes, including manager assignments. Keep the
        // protocol value stable so the server's actor validation accepts it.
        syncOrder(mergedOrder, partner, 'admin');
      }
      if (phone) {
        const custRef = doc(db, COL.CUSTOMERS, phone);
        const custData = { name, phone, address, last_seen: Timestamp.now() };
        if (selectedGps) custData.gps = selectedGps;
        // Set created_at only on first insert so we don't overwrite the
        // original signup time on every order save.
        const existing = await getDoc(custRef);
        if (!existing.exists()) custData.created_at = Timestamp.now();
        // If this save records a real discount and the customer has an
        // active thank-you offer pending, treat that offer as redeemed and
        // clear it in the same write — regardless of whether the discount
        // matched, exceeded, or undercut the eligible amount. Read from the
        // freshly-fetched server doc so a concurrent thank-you send from
        // another session isn't missed by the local in-memory map.
        const persistedDiscount = Number(patch.discount);
        const existingOfferAmount = Number(existing.exists() ? existing.data()?.active_offer_amount : 0);
        if (Number.isFinite(persistedDiscount) && persistedDiscount > 0 && existingOfferAmount > 0) {
          custData.active_offer_amount = null;
          custData.active_offer_valid_until = null;
          custData.active_offer_sent_at = null;
        }
        await setDoc(custRef, custData, { merge: true });
        const prevCust = customers.get(phone) || {};
        customers.set(phone, { ...prevCust, phone, ...custData });
      }
      // Cascade status back to the source restaurant order so the individual
      // TCD/A1 admin sees a synchronised state:
      //   delivered  → Approved
      //   cancelled  → Rejected
      //   assigned / out_for_delivery → In Progress
      //   new        → no cascade (source keeps whatever it started as)
      const SOURCE_STATUS_MAP = {
        delivered: 'Approved',
        cancelled: 'Rejected',
        fake: 'Rejected',
        assigned: 'In Progress',
        out_for_delivery: 'In Progress',
      };
      // Mirror the toggleFake button's un-fake cascade: if this save is
      // clearing a previously-fake order, restore the source to 'In Progress'
      // even if the new status itself wouldn't normally cascade.
      const isUnfaking = o.is_fake === true && newStatus !== 'fake';
      const sourceStatus = isUnfaking ? 'In Progress' : SOURCE_STATUS_MAP[newStatus];
      if (sourceStatus) {
        if (!o.source_doc_path) {
          // Only nag for terminal states — "In Progress" mirroring is best-effort.
          if (newStatus === 'delivered' || newStatus === 'cancelled') {
            Swal.fire({
              icon: 'warning',
              title: 'Saved, but source not linked',
              html: `This order has no <code>source_doc_path</code> — likely placed before the mirror was deployed.<br>Mark it as <strong>${sourceStatus}</strong> manually in the restaurant's admin.`,
            });
            return;
          }
        } else {
          const [coll, docId] = o.source_doc_path.split('/');
          if (coll && docId) {
            try {
              await updateDoc(doc(db, coll, docId), { status: sourceStatus });
            } catch (err) {
              console.warn('Source order cascade failed:', err);
              Swal.fire({ icon: 'warning', title: 'Saved, but source not updated', text: err.message });
              return;
            }
          }
        }
      }
      window.bbDone();
      Swal.fire({ icon: 'success', title: 'Saved', timer: 1200, showConfirmButton: false });
    } catch (e) {
      window.bbDone();
      Swal.fire({ icon: 'error', title: 'Save failed', text: e.message });
    }
  });

  card.querySelector('[data-act="toggleFake"]').addEventListener('click', async () => {
    const nowFake = !o.is_fake;
    const confirmed = await Swal.fire({
      icon: nowFake ? 'warning' : 'question',
      title: nowFake ? 'Mark as fake order?' : 'Remove fake flag?',
      text: nowFake
        ? 'This order will be flagged as fake (customer did not confirm on WhatsApp).'
        : 'This order will be restored to normal.',
      showCancelButton: true,
      confirmButtonText: nowFake ? 'Yes, mark fake' : 'Yes, restore',
      confirmButtonColor: nowFake ? '#dc2626' : '#16a34a',
    });
    if (!confirmed.isConfirmed) return;
    try {
      window.bbBusy('Updating…');
      await updateDoc(doc(db, COL.ORDERS, o.id), { is_fake: nowFake, status: nowFake ? 'fake' : 'new' });
      // Tell the notification server. Marking fake is a terminal status on
      // the server → it drops the tracking entry. Unmarking fake sets status
      // back to 'new' → the entry re-enters as a fresh "first sight" if the
      // server had already purged it.
      {
        const mergedOrder = {
          ...o,
          is_fake: nowFake,
          status: nowFake ? 'fake' : 'new',
          id: o.id,
        };
        const restPhone = partnerPhoneFor(mergedOrder);
        if (restPhone) mergedOrder.restaurant_phone = restPhone;
        const assignedStaff = staff.find(s => s.uid === o.delivery_staff_id);
        const partner = assignedStaff
          ? { name: assignedStaff.name || '', phone: assignedStaff.phone || '' }
          : null;
        syncOrder(mergedOrder, partner, 'admin');
      }
      // Cascade source restaurant doc both ways:
      //   mark fake   → source becomes 'Rejected'
      //   unmark fake → source restored to 'In Progress' (best-effort; we don't
      //                 know its pre-fake status, so this is the safe default
      //                 that re-opens the row in the source admin queue).
      const targetSourceStatus = nowFake ? 'Rejected' : 'In Progress';
      // Normalise the stored path — trim whitespace and strip stray leading/
      // trailing slashes so `doc(db, path)` always gets a clean Firestore path.
      // (Previously a single leading `/` made split('/')[0] an empty string,
      // which silently skipped the cascade.)
      const rawPath = String(o.source_doc_path || '').trim().replace(/^\/+|\/+$/g, '');
      if (rawPath) {
        try {
          await updateDoc(doc(db, rawPath), { status: targetSourceStatus });
        } catch (err) {
          console.warn('Source order cascade failed for path:', rawPath, err);
          window.bbDone();
          Swal.fire({
            icon: 'warning',
            title: nowFake ? 'Flagged, but source not updated' : 'Restored, but source not updated',
            html: `Path: <code>${escapeHtml(rawPath)}</code><br>${escapeHtml(err.message)}`,
          });
          return;
        }
      } else {
        // Older orders placed before the mirror's source_doc_path was deployed
        // have nothing to cascade to — surface this so the admin knows to flip
        // the matching row in the restaurant's own admin manually.
        window.bbDone();
        Swal.fire({
          icon: 'warning',
          title: nowFake ? 'Flagged here, but source not linked' : 'Restored here, but source not linked',
          html: `This order has no <code>source_doc_path</code> — likely placed before the mirror was deployed.<br>Mark it as <strong>${targetSourceStatus}</strong> manually in the restaurant's admin.`,
        });
        return;
      }
      window.bbDone();
    } catch (e) {
      window.bbDone();
      Swal.fire({ icon: 'error', title: 'Update failed', text: e.message });
    }
  });

  if (canDeleteOrder) card.querySelector('[data-act="deleteOrder"]').addEventListener('click', async () => {
    const confirmed = await Swal.fire({
      icon: 'warning',
      title: 'Delete this order?',
      html: 'This will permanently remove the order from BankiBites <strong>and</strong> from the source restaurant’s orders. This cannot be undone.',
      showCancelButton: true,
      confirmButtonText: 'Yes, delete',
      confirmButtonColor: '#dc2626',
    });
    if (!confirmed.isConfirmed) return;
    try {
      window.bbBusy('Deleting…');
      // Delete the source restaurant doc first (best-effort) so the originating
      // queue is cleared even if the mirror delete somehow fails afterwards.
      const rawPath = String(o.source_doc_path || '').trim().replace(/^\/+|\/+$/g, '');
      let sourceWarn = null;
      if (rawPath) {
        try {
          await deleteDoc(doc(db, rawPath));
        } catch (err) {
          console.warn('Source order delete failed for path:', rawPath, err);
          sourceWarn = { path: rawPath, message: err.message };
        }
      }
      await deleteDoc(doc(db, COL.ORDERS, o.id));
      // Tell the notification server to drop its tracking entry so the
      // scheduled ETA scanner stops queuing a deleted order.
      syncOrderDelete(o.id, 'admin');
      window.bbDone();
      if (sourceWarn) {
        Swal.fire({
          icon: 'warning',
          title: 'Deleted here, but source delete failed',
          html: `Path: <code>${escapeHtml(sourceWarn.path)}</code><br>${escapeHtml(sourceWarn.message)}<br>Remove the matching row in the restaurant’s admin manually.`,
        });
      } else if (!rawPath) {
        Swal.fire({
          icon: 'info',
          title: 'Deleted here only',
          text: 'This order had no source_doc_path — nothing to delete in the source restaurant’s admin.',
        });
      }
    } catch (e) {
      window.bbDone();
      Swal.fire({ icon: 'error', title: 'Delete failed', text: e.message });
    }
  });

  return card;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}
function escapeAttr(s) { return escapeHtml(s).replace(/"/g, '&quot;'); }

// Name shown inside the customer chip is hard-truncated so it never breaks
// the card layout on narrow screens. The full name remains visible in the
// "Customer name" input directly below the chip, so nothing is lost.
const CHIP_NAME_MAX = 14;
function chipLabel(name, phone) {
  const n = String(name || '').trim() || '—';
  const trimmed = n.length > CHIP_NAME_MAX ? n.slice(0, CHIP_NAME_MAX - 1).trimEnd() + '…' : n;
  return phone ? `${trimmed} · ${phone}` : trimmed;
}
