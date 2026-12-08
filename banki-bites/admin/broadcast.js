import { COL } from '../firebase-config.js';
import {
  doc, setDoc, collection, query, where, orderBy, limit, startAfter, getDocs, Timestamp,
} from 'https://www.gstatic.com/firebasejs/9.20.0/firebase-firestore.js';
import { loadCustomers } from './customers.js';

const FOOTER = 'ଏହିପରି message ଆଉ ପାଇବାକୁ ନ ଚାହିଁଲେ "Stop" reply କରନ୍ତୁ ।\n\n_Team BankiBites :)_';
// Default body for the "Offer expiring" segment — auto-loaded when the
// admin picks that segment and the composer is empty. Uses the {name},
// {discount}, {expiry} placeholders supported by personalize().
const EXPIRING_TEMPLATE = 'ନମସ୍କାର {name} !\n\nଆପଣଙ୍କ *₹{discount}/- OFF (Above 200/-)* BankiBites coupon *{expiry}* ରେ expire ହୋଇଯିବ — ଆଜି ଏହାକୁ use କରିବାର ଠିକ୍ ଦିନ\n\nOffer ଶେଷ ହେବା ପୂର୍ବରୁ BankiBites app କିମ୍ବା website ରେ order କରନ୍ତୁ ।';
const QUEUE_KEY = 'bb_broadcast_queue_v1';
const NAME_FALLBACK = 'Dear';

function queueStorageKey() {
  return window.__bbAdminRole === 'manager' ? `${QUEUE_KEY}_manager` : QUEUE_KEY;
}

// Guard-rails to avoid tripping WhatsApp's bulk/velocity spam heuristics —
// the kind of thing that gets a Business-app number blocked for 24h after
// rapid identical sends. See the 2026-01 incident notes.
const COOLDOWN_MS = 20_000;
const DAILY_CAP = 25;
const CAP_KEY = 'bb_broadcast_sent_v1';
// Lighter guard-rails for the "Offer expiring" utility segment: faster pacing,
// higher cap, and the cap is a *warning* with a "Proceed anyway" override
// rather than a hard block. Trip-wire for the admin, not a wall.
const UTILITY_COOLDOWN_MS = 5_000;
const UTILITY_DAILY_CAP = 50;
const UTILITY_CAP_KEY = 'bb_broadcast_utility_sent_v1';

function todayKey() {
  const t = new Date();
  return `${t.getFullYear()}-${String(t.getMonth()+1).padStart(2,'0')}-${String(t.getDate()).padStart(2,'0')}`;
}
function readSentToday(key = CAP_KEY) {
  try {
    const raw = JSON.parse(localStorage.getItem(key) || 'null');
    if (raw && raw.date === todayKey()) return Number(raw.count) || 0;
  } catch (e) {}
  return 0;
}
function bumpSentToday(key = CAP_KEY) {
  try {
    const n = readSentToday(key) + 1;
    localStorage.setItem(key, JSON.stringify({ date: todayKey(), count: n }));
    return n;
  } catch (e) { return 0; }
}

// Look back this many days when computing "last order". Trimmed from 180→60
// to cap daily Firestore reads — customers with no delivered order in the
// last 60 days land in the "Lost 60d+" segment either way.
const ORDER_LOOKBACK_DAYS = 60;

// Win-back lifecycle segments, by days since last delivered order. Customers
// with no order in the look-back window are folded into "Lost 60d+".
const SEGMENTS = [
  { id: 'all',      label: 'All',            icon: 'fa-users' },
  { id: 'active',   label: 'Active ≤14d',    icon: 'fa-fire' },
  { id: 'cooling',  label: 'Cooling 15–30d', icon: 'fa-hourglass-half' },
  { id: 'lapsed',   label: 'Lapsed 31–60d',  icon: 'fa-clock-rotate-left' },
  { id: 'lost',     label: 'Lost 60d+',      icon: 'fa-heart-crack' },
  { id: 'expiring', label: 'Offer expiring', icon: 'fa-gift' },
];

function segmentOf(daysAgo) {
  if (daysAgo === null) return 'lost';
  if (daysAgo <= 14) return 'active';
  if (daysAgo <= 30) return 'cooling';
  if (daysAgo <= 60) return 'lapsed';
  return 'lost';
}
// Returns YYYY-MM-DD for the local "today" and "tomorrow" — string compare
// against the customer doc's active_offer_valid_until (which is stored in
// the same shape) avoids any Timestamp/Date juggling.
function todayStr() {
  const t = new Date(); t.setHours(0,0,0,0);
  const y = t.getFullYear(), m = String(t.getMonth()+1).padStart(2,'0'), d = String(t.getDate()).padStart(2,'0');
  return `${y}-${m}-${d}`;
}
function tomorrowStr() {
  const t = new Date(); t.setHours(0,0,0,0); t.setDate(t.getDate()+1);
  const y = t.getFullYear(), m = String(t.getMonth()+1).padStart(2,'0'), d = String(t.getDate()).padStart(2,'0');
  return `${y}-${m}-${d}`;
}
function hasExpiringOffer(c) {
  const amt = Number(c && c.active_offer_amount);
  const until = String((c && c.active_offer_valid_until) || '');
  if (!Number.isFinite(amt) || amt <= 0) return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(until)) return false;
  return until === todayStr() || until === tomorrowStr();
}
async function loadExpiringOfferCustomers(db) {
  const snap = await getDocs(query(
    collection(db, COL.CUSTOMERS),
    where('active_offer_amount', '>', 0),
  ));
  const map = new Map();
  snap.forEach(d => {
    const data = d.data();
    const customer = {
      phone: d.id,
      name: data.name || '',
      not_interested: !!data.not_interested,
      active_offer_amount: data.active_offer_amount,
      active_offer_valid_until: data.active_offer_valid_until,
    };
    if (hasExpiringOffer(customer)) map.set(d.id, customer);
  });
  return map;
}
function formatExpiry(until) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(until || ''))) return '';
  const d = new Date(until + 'T00:00:00');
  return `${d.getDate()} ${d.toLocaleDateString('en-IN', { month: 'short' })}`;
}
function inSegment(daysAgo, segId, c) {
  if (segId === 'all') return true;
  if (segId === 'expiring') return hasExpiringOffer(c);
  return segmentOf(daysAgo) === segId;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, ch =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

// Mirrors the prettyName rule from orders.js (the "Thank You" WhatsApp flow):
// auto-generated placeholder names like "BB 5" aren't real — only the alias
// inside parentheses counts ("BB 5 (Raj Kumar)" → "Raj Kumar"). Returns
// NAME_FALLBACK when no usable name exists so {name} always renders cleanly.
function displayName(rawName) {
  if (!rawName) return NAME_FALLBACK;
  const s = String(rawName).replace(/\s+/g, ' ').trim();
  if (!s) return NAME_FALLBACK;
  if (/^bb/i.test(s)) {
    const m = s.match(/\(([^)]+)\)/);
    const alias = m && m[1] ? m[1].trim() : '';
    return alias || NAME_FALLBACK;
  }
  return s;
}

function personalize(template, recipient) {
  if (!template) return '';
  const r = recipient || {};
  // Support {name}, {Name}, { name } — case- and whitespace-tolerant.
  // {discount} and {expiry} are populated for the "Offer expiring" segment;
  // for other segments they render as the empty string.
  const discount = (r.discount != null && Number.isFinite(+r.discount)) ? String(+r.discount) : '';
  const expiry = r.expiry || '';
  return template
    .replace(/\{\s*name\s*\}/gi, displayName(r.name))
    .replace(/\{\s*discount\s*\}/gi, discount)
    .replace(/\{\s*expiry\s*\}/gi, expiry);
}

function buildMessage(body, imageUrl, recipient) {
  const parts = [];
  const t = personalize((body || '').trim(), recipient);
  if (t) parts.push(t);
  const u = (imageUrl || '').trim();
  if (u) parts.push(u);
  parts.push(FOOTER);
  return parts.join('\n\n');
}

function loadQueue() {
  try {
    const raw = sessionStorage.getItem(queueStorageKey());
    if (!raw) return null;
    const q = JSON.parse(raw);
    if (!q || !Array.isArray(q.recipients)) return null;
    // Accept both the new schema (body + imageUrl, personalised per recipient)
    // and the legacy schema (pre-built message string) for in-flight queues.
    const hasNew = typeof q.body === 'string';
    const hasLegacy = typeof q.message === 'string';
    if (!hasNew && !hasLegacy) return null;
    return q;
  } catch { return null; }
}
export function hasPendingBroadcast() {
  return !!loadQueue();
}
function saveQueue(q) { sessionStorage.setItem(queueStorageKey(), JSON.stringify(q)); }
function clearQueue() { sessionStorage.removeItem(queueStorageKey()); }

// For each customer phone, returns the millisecond timestamp of their most
// recent delivered order in the last ORDER_LOOKBACK_DAYS. Customers without
// any delivered order in the window are simply absent from the map and end
// up in the "Never ordered" segment in the UI.
// 5-min cache so repeated tab opens during campaign composition don't re-fetch.
const BC_CACHE_TTL_MS = 5 * 60 * 1000;
let _lastOrderCache = null; // { t, map }

async function loadLastOrderByPhone(db) {
  if (_lastOrderCache && (Date.now() - _lastOrderCache.t) < BC_CACHE_TTL_MS) {
    return _lastOrderCache.map;
  }
  const cutoffMs = Date.now() - ORDER_LOOKBACK_DAYS * 86400000;
  const sinceTs = Timestamp.fromMillis(cutoffMs);
  // Page through the window in 200-doc chunks. Hard cap at 20 pages (4000
  // orders) as a safety net against a spike in orders.
  const PAGE_SIZE = 200;
  const MAX_PAGES = 20;
  const out = new Map();
  let cursor = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const constraints = [
      where('created_at', '>=', sinceTs),
      orderBy('created_at', 'desc'),
    ];
    if (cursor) constraints.push(startAfter(cursor));
    constraints.push(limit(PAGE_SIZE));
    const snap = await getDocs(query(collection(db, COL.ORDERS), ...constraints));
    if (snap.empty) break;
    snap.forEach(d => {
      const o = d.data();
      if (o.status === 'cancelled' || o.status === 'fake') return;
      const phone = (o.customer && o.customer.phone) || '';
      if (!phone) return;
      const ms = o.created_at?.toMillis?.();
      if (!ms) return;
      const prev = out.get(phone);
      if (!prev || ms > prev) out.set(phone, ms);
    });
    if (snap.size < PAGE_SIZE) break;
    cursor = snap.docs[snap.docs.length - 1];
  }
  _lastOrderCache = { t: Date.now(), map: out };
  return out;
}

// Full-history scan with NO 60-day cutoff. Runs only when admin clicks the
// "Lost 60d+" chip, so the default Broadcast load stays cheap. Returns a
// Map<phone, lastOrderMs> for every non-cancelled / non-fake order on record.
// Cache never auto-expires: hydrate on every Broadcast open, refresh only
// when the admin explicitly clicks the "Lost 60d+" chip.
const DEEP_CACHE_KEY = 'bb_bc_lost_deep_v1';

function readDeepCache() {
  try {
    const raw = JSON.parse(localStorage.getItem(DEEP_CACHE_KEY) || 'null');
    if (!raw || typeof raw.t !== 'number' || !raw.map) return null;
    return { t: raw.t, map: new Map(Object.entries(raw.map).map(([p, ms]) => [p, Number(ms)])) };
  } catch { return null; }
}
function writeDeepCache(map) {
  try {
    const obj = {};
    map.forEach((ms, phone) => { obj[phone] = ms; });
    localStorage.setItem(DEEP_CACHE_KEY, JSON.stringify({ t: Date.now(), map: obj }));
  } catch (err) {
    console.warn('[broadcast] deep-cache write failed:', err.message);
  }
}

// Guard only against concurrent in-flight calls (rapid double-click on the
// Lost chip). Cleared on both success and failure so the *next* click truly
// refetches — the latch inside renderBroadcast handles single-render de-dup.
let _lostDeepScanPromise = null;
async function loadLastOrderByPhoneDeep(db) {
  if (_lostDeepScanPromise) return _lostDeepScanPromise;
  _lostDeepScanPromise = (async () => {
    const PAGE_SIZE = 300;
    const MAX_PAGES = 200;
    const out = new Map();
    let cursor = null;
    for (let i = 0; i < MAX_PAGES; i++) {
      const constraints = [orderBy('created_at', 'desc')];
      if (cursor) constraints.push(startAfter(cursor));
      constraints.push(limit(PAGE_SIZE));
      const snap = await getDocs(query(collection(db, COL.ORDERS), ...constraints));
      if (snap.empty) break;
      snap.forEach(d => {
        const o = d.data();
        if (o.status === 'cancelled' || o.status === 'fake') return;
        const phone = (o.customer && o.customer.phone) || '';
        if (!phone) return;
        const ms = o.created_at?.toMillis?.();
        if (!ms) return;
        const prev = out.get(phone);
        if (!prev || ms > prev) out.set(phone, ms);
      });
      if (snap.size < PAGE_SIZE) break;
      cursor = snap.docs[snap.docs.length - 1];
    }
    writeDeepCache(out);
    return out;
  })();
  try {
    const result = await _lostDeepScanPromise;
    _lostDeepScanPromise = null;
    return result;
  } catch (err) {
    _lostDeepScanPromise = null;
    throw err;
  }
}

export async function renderBroadcast(root, db) {
  const isManager = window.__bbAdminRole === 'manager';
  const initialSegment = isManager ? 'expiring' : 'all';
  const visibleSegments = isManager ? SEGMENTS.filter(s => s.id === 'expiring') : SEGMENTS;
  root.innerHTML = `
    <section class="bb-bc ${isManager ? 'bb-bc--manager' : ''}">
      <div class="bb-bc__stats">
        <div class="bb-bc__stat">
          <div class="bb-bc__stat-icon bb-bc__stat-icon--total"><i class="fas fa-users"></i></div>
          <div class="bb-bc__stat-body">
            <div class="bb-bc__stat-num" id="bcStatTotal">0</div>
            <div class="bb-bc__stat-label">Total customers</div>
          </div>
        </div>
        <div class="bb-bc__stat">
          <div class="bb-bc__stat-icon bb-bc__stat-icon--ok"><i class="fas fa-paper-plane"></i></div>
          <div class="bb-bc__stat-body">
            <div class="bb-bc__stat-num" id="bcStatEligible">0</div>
            <div class="bb-bc__stat-label">Eligible</div>
          </div>
        </div>
        <div class="bb-bc__stat">
          <div class="bb-bc__stat-icon bb-bc__stat-icon--off"><i class="fas fa-ban"></i></div>
          <div class="bb-bc__stat-body">
            <div class="bb-bc__stat-num" id="bcStatOpted">0</div>
            <div class="bb-bc__stat-label">Opted out</div>
          </div>
        </div>
        <div class="bb-bc__stat bb-bc__stat--accent">
          <div class="bb-bc__stat-icon bb-bc__stat-icon--sel"><i class="fas fa-check-double"></i></div>
          <div class="bb-bc__stat-body">
            <div class="bb-bc__stat-num" id="bcStatSelected">0</div>
            <div class="bb-bc__stat-label">Selected</div>
          </div>
        </div>
      </div>

      <div class="bb-bc__grid">
        <!-- Composer card -->
        <article class="bb-bc__card bb-bc__composer">
          <div class="bb-bc__card-head">
            <h3><i class="fas fa-pen-to-square"></i> Compose message</h3>
            <span class="bb-bc__badge bb-bc__badge--soft">Step 1</span>
          </div>

          <div class="bb-bc__field">
            <label for="bcMsg">Message text</label>
            <textarea id="bcMsg" class="bb-bc__textarea" rows="5"
              maxlength="900"
              placeholder="e.g. Hi {name}, today only — 20% off on all Chinese combos at The Cafe Darbar. Order on the BankiBites app or web!"></textarea>
            <div class="bb-bc__field-foot">
              <span class="bb-bc__hint">
                Use <button type="button" id="bcInsertName" class="bb-bc__chip">
                  <i class="fas fa-user"></i> Insert {name}
                </button>
                — replaced with each customer's first name (falls back to "Friend").
                For the <strong>Offer expiring</strong> segment, also use
                <code>{discount}</code> and <code>{expiry}</code>.
                Footer is appended automatically.
              </span>
              <span class="bb-bc__count"><span id="bcMsgCount">0</span> / 900</span>
            </div>
          </div>

          <div class="bb-bc__field">
            <label for="bcImg">Preview image URL <span class="bb-bc__optional">optional</span></label>
            <div class="bb-bc__input-row">
              <input id="bcImg" class="bb-bc__input" type="url"
                placeholder="https://akcreation-apps.com/banki-bites/banner.jpg">
            </div>
            <span class="bb-bc__hint">WhatsApp previews the URL — it can't attach images via a deep-link.</span>
          </div>

          <div class="bb-bc__field">
            <label>Final message preview</label>
            <div class="bb-bc__preview-tag">
              <i class="fas fa-eye"></i>
              Previewing as <strong id="bcPreviewName">Friend</strong>
              <span class="bb-bc__hint" id="bcPreviewSrc"></span>
            </div>
            <div class="bb-bc__phone">
              <div class="bb-bc__bubble">
                <pre id="bcPreview" class="bb-bc__bubble-text"></pre>
                <div class="bb-bc__bubble-time"><i class="fas fa-check-double"></i> now</div>
              </div>
            </div>
          </div>
        </article>

        <!-- Recipients card -->
        <article class="bb-bc__card">
          <div class="bb-bc__card-head">
            <h3><i class="fas fa-address-book"></i> Recipients</h3>
            ${isManager ? '' : '<span class="bb-bc__badge bb-bc__badge--soft">Step 2</span>'}
          </div>

          <div class="bb-bc__segments" id="bcSegments" role="tablist" aria-label="Customer segments">
            ${visibleSegments.map(s => `
              <button type="button"
                      class="bb-bc__seg ${s.id === initialSegment ? 'is-active' : ''}"
                      data-seg="${s.id}"
                      role="tab"
                      aria-selected="${s.id === initialSegment ? 'true' : 'false'}">
                <i class="fas ${s.icon}"></i>
                <span class="bb-bc__seg-label">${s.label}</span>
                <span class="bb-bc__seg-count" data-seg-count="${s.id}">0</span>
              </button>
            `).join('')}
          </div>

          <div class="bb-bc__toolbar">
            <div class="bb-bc__search">
              <i class="fas fa-search"></i>
              <input id="bcSearch" type="search" placeholder="${isManager ? 'Search name or phone…' : 'Search name, phone or address…'}">
            </div>
            <div class="bb-bc__toolbar-actions">
              <button type="button" class="bb-bc__btn bb-bc__btn--ghost" id="bcSelectAll">
                <i class="fas fa-check"></i> Select all in view
              </button>
              <button type="button" class="bb-bc__btn bb-bc__btn--ghost" id="bcClearSel">
                <i class="fas fa-xmark"></i> Clear
              </button>
            </div>
          </div>

          <div class="bb-bc__list-head">
            <span id="bcRecCount" class="bb-bc__list-count"></span>
            <span id="bcSegHint" class="bb-bc__list-hint"></span>
            <span id="bcDeepCacheStatus" class="bb-bc__list-hint" hidden></span>
          </div>

          <div id="bcList" class="bb-bc__list" role="list"></div>
        </article>
      </div>

      <footer class="bb-bc__actionbar">
        <div class="bb-bc__actionbar-info">
          <i class="fas fa-circle-info"></i>
          <span id="bcSelInfo">No recipients selected.</span>
        </div>
        <button id="bcStart" class="bb-bc__btn bb-bc__btn--primary" disabled>
          <i class="fab fa-whatsapp"></i> Start broadcast
        </button>
      </footer>
    </section>
  `;

  const statTotal    = root.querySelector('#bcStatTotal');
  const statEligible = root.querySelector('#bcStatEligible');
  const statOpted    = root.querySelector('#bcStatOpted');
  const statSelected = root.querySelector('#bcStatSelected');
  const msgCount     = root.querySelector('#bcMsgCount');
  const insertNameBtn= root.querySelector('#bcInsertName');
  const previewName  = root.querySelector('#bcPreviewName');
  const previewSrc   = root.querySelector('#bcPreviewSrc');
  const segmentsEl   = root.querySelector('#bcSegments');
  const segHint      = root.querySelector('#bcSegHint');
  const deepStatusEl = root.querySelector('#bcDeepCacheStatus');

  const msgEl    = root.querySelector('#bcMsg');
  const imgEl    = root.querySelector('#bcImg');
  const previewEl= root.querySelector('#bcPreview');
  const listEl   = root.querySelector('#bcList');
  const searchEl = root.querySelector('#bcSearch');
  const selAllBtn= root.querySelector('#bcSelectAll');
  const clearBtn = root.querySelector('#bcClearSel');
  const startBtn = root.querySelector('#bcStart');
  const recCount = root.querySelector('#bcRecCount');
  const selInfo  = root.querySelector('#bcSelInfo');

  const selected = new Set();
  let customers = []; // [{phone, name, address, not_interested, lastOrderAt, daysAgo, active_offer_amount, active_offer_valid_until}]
  let term = '';
  let activeSeg = initialSegment;
  // Tracks whether the current composer body was auto-loaded from a segment
  // template (vs. typed by the admin). We only auto-load and auto-clear
  // when this flag matches — never clobber admin-typed content.
  let autoFilled = isManager;
  if (isManager) msgEl.value = EXPIRING_TEMPLATE;
  // One-shot latch: full-history order scan for the "Lost 60d+" chip runs at
  // most once per Broadcast open (see the segment click handler below).
  let _lostDeepScanDone = false;

  function hasRealName(c) {
    // A "real" name is anything that survives the prettyName rule — i.e. not
    // empty and not an unaliased "BB N" placeholder.
    return displayName(c.name) !== NAME_FALLBACK;
  }
  function toRecipient(c) {
    return {
      name: c.name || '',
      discount: c.active_offer_amount,
      expiry: formatExpiry(c.active_offer_valid_until),
    };
  }
  function pickSampleRecipient() {
    // Prefer the first selected eligible customer with a real name. Falls
    // back to any eligible customer with a real name in the active segment
    // (so segments like "Offer expiring" preview with a real discount /
    // expiry), then any eligible real-named customer, then the fallback.
    const selectedReal = customers.find(c => selected.has(c.phone) && eligible(c) && hasRealName(c));
    if (selectedReal) return { recipient: toRecipient(selectedReal), source: 'selected' };
    const segReal = customers.find(c => eligible(c) && hasRealName(c) && matchesSeg(c));
    if (segReal) return { recipient: toRecipient(segReal), source: 'sample' };
    const anyReal = customers.find(c => eligible(c) && hasRealName(c));
    if (anyReal) return { recipient: toRecipient(anyReal), source: 'sample' };
    return { recipient: { name: NAME_FALLBACK }, source: 'fallback' };
  }

  function updatePreview() {
    const sample = pickSampleRecipient();
    previewEl.textContent = buildMessage(msgEl.value, imgEl.value, sample.recipient);
    msgCount.textContent = msgEl.value.length;
    previewName.textContent = displayName(sample.recipient.name);
    const hasPlaceholder = /\{\s*name\s*\}/i.test(msgEl.value);
    previewSrc.textContent = hasPlaceholder
      ? (sample.source === 'selected' ? '(first selected recipient)'
         : sample.source === 'sample'  ? '(sample — pick recipients to personalise)'
         : '(fallback — no named customers yet)')
      : '(add {name} to personalise per recipient)';
  }
  function updateSelInfo() {
    const n = selected.size;
    selInfo.textContent = n === 0
      ? 'No recipients selected.'
      : `${n} recipient${n === 1 ? '' : 's'} ready to broadcast.`;
    startBtn.disabled = n === 0;
    statSelected.textContent = n;
  }
  function updateStats() {
    const total = customers.length;
    const opted = customers.filter(c => c.not_interested).length;
    statTotal.textContent = total;
    statEligible.textContent = total - opted;
    statOpted.textContent = opted;
  }
  function eligible(c) { return !c.not_interested; }
  function matchesSeg(c) { return inSegment(c.daysAgo, activeSeg, c); }
  function calendarDaysAgo(lastMs) {
    if (lastMs === null || lastMs === undefined) return null;
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const that  = new Date(lastMs); that.setHours(0, 0, 0, 0);
    return Math.round((today - that) / 86400000);
  }
  function daysAgoLabel(daysAgo) {
    if (daysAgo === null) return 'Never ordered';
    if (daysAgo === 0) return 'Ordered today';
    if (daysAgo === 1) return 'Ordered yesterday';
    return `Ordered ${daysAgo}d ago`;
  }
  // Applies a {phone → lastOrderMs} map from the deep-history scan onto the
  // in-memory customer list, filling real daysAgo for rows the 60d sweep
  // left blank. Returns the count of rows updated.
  function applyDeepMap(deepMap) {
    let filled = 0;
    for (const c of customers) {
      if (c.daysAgo !== null) continue;
      const ms = deepMap.get(c.phone);
      if (!ms) continue;
      c.lastOrderAt = ms;
      c.daysAgo = calendarDaysAgo(ms);
      filled += 1;
    }
    return filled;
  }
  // Renders the "Lost 60d+ data cached at HH:MM" pill shown next to the
  // list header. Hidden until the deep scan has produced data.
  function renderDeepCacheStatus(cachedAtMs) {
    if (!deepStatusEl) return;
    if (!cachedAtMs) { deepStatusEl.hidden = true; return; }
    const t = new Date(cachedAtMs);
    const hh = String(t.getHours()).padStart(2, '0');
    const mm = String(t.getMinutes()).padStart(2, '0');
    const dd = String(t.getDate()).padStart(2, '0');
    const mo = String(t.getMonth() + 1).padStart(2, '0');
    deepStatusEl.hidden = false;
    deepStatusEl.innerHTML = `<i class="fas fa-database"></i> Lost 60d+ history cached • ${dd}/${mo} ${hh}:${mm}`;
  }
  function daysAgoIcon(daysAgo) {
    return ({
      active:  'fa-fire',
      cooling: 'fa-hourglass-half',
      lapsed:  'fa-clock-rotate-left',
      lost:    'fa-heart-crack',
    })[segmentOf(daysAgo)];
  }
  function updateSegments() {
    const counts = { all: 0, active: 0, cooling: 0, lapsed: 0, lost: 0, expiring: 0 };
    for (const c of customers) {
      if (!eligible(c)) continue;
      counts.all += 1;
      counts[segmentOf(c.daysAgo)] += 1;
      if (hasExpiringOffer(c)) counts.expiring += 1;
    }
    for (const id of Object.keys(counts)) {
      const el = segmentsEl.querySelector(`[data-seg-count="${id}"]`);
      if (el) el.textContent = counts[id];
    }
    const seg = SEGMENTS.find(s => s.id === activeSeg);
    segHint.textContent = seg && seg.id !== 'all'
      ? `Filter: ${seg.label}`
      : '';
  }
  function initials(name, phone) {
    const n = (name || '').trim();
    if (n) {
      const parts = n.split(/\s+/).slice(0, 2);
      return parts.map(p => p[0]).join('').toUpperCase();
    }
    return (phone || '?').slice(-2);
  }
  function avatarHue(seed) {
    let h = 0;
    for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) & 0xffff;
    return h % 360;
  }
  function matchesTerm(c) {
    if (!term) return true;
    const t = term.toLowerCase();
    return (c.name || '').toLowerCase().includes(t)
      || (c.phone || '').includes(t)
      || (!isManager && (c.address || '').toLowerCase().includes(t));
  }

  function renderList() {
    const rows = customers
      .filter(matchesSeg)
      .filter(matchesTerm)
      .sort((a, b) => {
        // Within a segment, sort by most-recent activity desc; "never" customers go last.
        const ta = a.lastOrderAt ?? -Infinity;
        const tb = b.lastOrderAt ?? -Infinity;
        if (tb !== ta) return tb - ta;
        return (a.name || '').localeCompare(b.name || '');
      });

    recCount.textContent = `Showing ${rows.length} of ${customers.length}`;

    if (!rows.length) {
      listEl.innerHTML = `
        <div class="bb-bc__empty">
          <i class="fas fa-magnifying-glass"></i>
          <div>No customers match your search.</div>
        </div>`;
      return;
    }
    listEl.innerHTML = rows.map(c => {
      const opted = !!c.not_interested;
      const checked = selected.has(c.phone) ? 'checked' : '';
      const disabled = opted ? 'disabled' : '';
      const hue = avatarHue(c.phone);
      const init = initials(c.name, c.phone);
      return `
        <label class="bb-bc__row ${opted ? 'is-opted-out' : ''}" data-phone="${escapeHtml(c.phone)}">
          <input type="checkbox" class="bb-bc__chk" ${checked} ${disabled}
                 data-phone="${escapeHtml(c.phone)}">
          <span class="bb-bc__avatar" style="background:hsl(${hue} 65% 45%);">${escapeHtml(init)}</span>
          <div class="bb-bc__who">
            <div class="bb-bc__name">
              ${escapeHtml(c.name || '(no name)')}
              ${opted ? `<span class="bb-bc__pill"><i class="fas fa-ban"></i> Opted out</span>` : ''}
            </div>
            <div class="bb-bc__meta">
              <span class="bb-bc__meta-item"><i class="fas fa-phone"></i> ${escapeHtml(c.phone)}</span>
              ${isManager ? '' : `<span class="bb-bc__meta-item bb-bc__life bb-bc__life--${segmentOf(c.daysAgo)}">
                <i class="fas ${daysAgoIcon(c.daysAgo)}"></i> ${escapeHtml(daysAgoLabel(c.daysAgo))}
              </span>`}
              ${!isManager && c.address ? `<span class="bb-bc__meta-item bb-bc__addr"><i class="fas fa-location-dot"></i> ${escapeHtml(c.address)}</span>` : ''}
            </div>
          </div>
          ${isManager ? '' : `<button type="button" class="bb-bc__btn bb-bc__btn--toggle ${opted ? 'is-restore' : ''}"
                  data-phone="${escapeHtml(c.phone)}" data-opt="${opted ? '1' : '0'}"
                  title="${opted ? 'Restore' : 'Mark not interested'}">
            <i class="fas ${opted ? 'fa-rotate-left' : 'fa-ban'}"></i>
            <span>${opted ? 'Restore' : 'Mark not interested'}</span>
          </button>`}
        </label>
      `;
    }).join('');
  }

  async function setNotInterested(phone, value) {
    window.bbBusy(value ? 'Marking…' : 'Restoring…');
    try {
      await setDoc(doc(db, COL.CUSTOMERS, phone), { not_interested: !!value }, { merge: true });
      const c = customers.find(x => x.phone === phone);
      if (c) c.not_interested = !!value;
      if (value) selected.delete(phone);
    } finally {
      window.bbDone();
    }
    renderList();
    updateSelInfo();
    updateStats();
    updateSegments();
  }

  // Any typed change clears the auto-filled flag, so a later segment switch
  // won't overwrite or erase the admin's custom message.
  msgEl.addEventListener('input', () => { autoFilled = false; updatePreview(); });
  imgEl.addEventListener('input', updatePreview);

  insertNameBtn.addEventListener('click', () => {
    const start = msgEl.selectionStart ?? msgEl.value.length;
    const end = msgEl.selectionEnd ?? msgEl.value.length;
    const before = msgEl.value.slice(0, start);
    const after = msgEl.value.slice(end);
    const needsSpaceBefore = before && !/\s$/.test(before);
    const insert = (needsSpaceBefore ? ' ' : '') + '{name}';
    msgEl.value = before + insert + after;
    const caret = (before + insert).length;
    msgEl.focus();
    msgEl.setSelectionRange(caret, caret);
    updatePreview();
  });

  searchEl.addEventListener('input', () => { term = searchEl.value.trim(); renderList(); });

  selAllBtn.addEventListener('click', () => {
    customers.filter(eligible).filter(matchesSeg).filter(matchesTerm).forEach(c => selected.add(c.phone));
    renderList(); updateSelInfo(); updatePreview();
  });

  segmentsEl.addEventListener('click', async e => {
    const btn = e.target.closest('.bb-bc__seg');
    if (!btn) return;
    const id = btn.dataset.seg;
    if (isManager && id !== 'expiring') return;
    if (id === activeSeg) return;
    activeSeg = id;
    segmentsEl.querySelectorAll('.bb-bc__seg').forEach(b => {
      const on = b.dataset.seg === id;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    // Auto-load the "Offer expiring" template when the admin enters that
    // segment with an empty (or previously auto-filled) composer. Clear
    // the template again on the way out. Never overwrites admin-typed
    // content — `autoFilled` is cleared the moment they edit the message.
    if (id === 'expiring' && (msgEl.value === '' || autoFilled)) {
      msgEl.value = EXPIRING_TEMPLATE;
      autoFilled = true;
    } else if (id !== 'expiring' && autoFilled && msgEl.value === EXPIRING_TEMPLATE) {
      msgEl.value = '';
      autoFilled = false;
    }
    updateSegments();
    renderList();
    updatePreview();
    // "Lost 60d+" shows real "Ordered Nd ago" labels. The default load uses
    // a cheap 60-day sweep so lost customers initially read "Never ordered";
    // the full-history data is fetched only when the admin clicks this chip.
    // Runs at most once per Broadcast open (latch) and persists the map to
    // localStorage so future opens hydrate for free until the next click.
    if (id === 'lost' && !_lostDeepScanDone) {
      // If a cache already exists, ask the admin whether to spend the reads
      // on a fresh fetch or stick with cached data. First-time (no cache)
      // goes straight to fetch — nothing to compare against.
      const cached = readDeepCache();
      let doFetch = true;
      if (cached) {
        const t = new Date(cached.t);
        const stamp = `${String(t.getDate()).padStart(2,'0')}/${String(t.getMonth()+1).padStart(2,'0')} ${String(t.getHours()).padStart(2,'0')}:${String(t.getMinutes()).padStart(2,'0')}`;
        const choice = await Swal.fire({
          title: 'Fetch latest or use cache?',
          html: `Cached "Lost 60d+" history was last fetched on <strong>${stamp}</strong>.<br><br>Fetching fresh data runs a full orders scan (Firestore reads). Cached data is instant and free.`,
          icon: 'question',
          showDenyButton: true,
          showCancelButton: true,
          confirmButtonText: '<i class="fas fa-rotate"></i> Fetch latest',
          denyButtonText: '<i class="fas fa-database"></i> Use cached',
          cancelButtonText: 'Cancel',
          reverseButtons: true,
        });
        if (choice.isDismissed) return;      // Cancel → don't latch, don't fetch
        if (choice.isDenied) {               // Use cached → latch, no fetch
          _lostDeepScanDone = true;
          return;
        }
        // Confirmed → fall through to fetch
        doFetch = true;
      }
      if (!doFetch) return;
      window.bbBusy('Fetching last-order dates…');
      try {
        const deepMap = await loadLastOrderByPhoneDeep(db);
        applyDeepMap(deepMap);
        _lostDeepScanDone = true;
        // Fresh fetch → persist cache (loadLastOrderByPhoneDeep already wrote
        // it; just read the stamp back so the badge shows the exact save time).
        const fresh = readDeepCache();
        renderDeepCacheStatus(fresh ? fresh.t : Date.now());
        updateSegments();
        renderList();
      } catch (err) {
        console.warn('[broadcast] deep lost-scan failed:', err.message);
      } finally {
        window.bbDone();
      }
    }
  });
  clearBtn.addEventListener('click', () => { selected.clear(); renderList(); updateSelInfo(); });

  listEl.addEventListener('change', e => {
    const cb = e.target.closest('.bb-bc__chk');
    if (!cb) return;
    const phone = cb.dataset.phone;
    if (cb.checked) selected.add(phone); else selected.delete(phone);
    updateSelInfo();
    updatePreview();
  });

  listEl.addEventListener('click', async e => {
    const btn = e.target.closest('.bb-bc__btn--toggle');
    if (!btn) return;
    e.preventDefault();
    const phone = btn.dataset.phone;
    const opted = btn.dataset.opt === '1';
    await setNotInterested(phone, !opted);
  });

  startBtn.addEventListener('click', async () => {
    if (!selected.size) return;
    const segment = isManager ? 'expiring' : activeSeg;
    const body = isManager ? EXPIRING_TEMPLATE : (msgEl.value || '');
    const imageUrl = isManager ? '' : (imgEl.value || '');
    // Validate using a fallback name so empty bodies with only a placeholder
    // don't slip past as "non-empty".
    const sample = buildMessage(body, imageUrl, { name: NAME_FALLBACK });
    if (!sample.trim() || sample.trim() === FOOTER) {
      Swal.fire({ icon: 'warning', title: 'Empty message', text: 'Type a message or paste an offer image URL first.' });
      return;
    }
    const recipients = customers
      .filter(c => selected.has(c.phone) && eligible(c))
      .map(c => ({
        phone: c.phone,
        name: c.name || '',
        discount: Number.isFinite(+c.active_offer_amount) ? +c.active_offer_amount : null,
        expiry: formatExpiry(c.active_offer_valid_until),
      }));
    if (!recipients.length) {
      Swal.fire({ icon: 'warning', title: 'No eligible recipients', text: 'All selected customers are opted out.' });
      return;
    }
    const personalised = /\{\s*name\s*\}/i.test(body);
    // "Offer expiring" is a transactional utility reminder (Odia only, no URL,
    // per-recipient {discount}/{expiry} variation, and the recipient has an
    // active offer they engaged with). Lower spam risk — gets the lighter
    // guard set (5s cooldown, 50/day soft cap with override). Everything
    // else keeps the strict 20s / 25/day hard cap.
    const isUtility = (segment === 'expiring');
    const capLimit = isUtility ? UTILITY_DAILY_CAP : DAILY_CAP;
    const capKey = isUtility ? UTILITY_CAP_KEY : CAP_KEY;
    const cooldownMs = isUtility ? UTILITY_COOLDOWN_MS : COOLDOWN_MS;
    const sentToday = readSentToday(capKey);
    const remainingToday = Math.max(0, capLimit - sentToday);
    // Hard block for promo broadcasts; utility just records the overage so
    // the warning banner below can nudge the admin.
    if (!isUtility && remainingToday <= 0) {
      Swal.fire({
        icon: 'error',
        title: 'Daily cap reached',
        html: `You've already sent <strong>${sentToday}</strong> broadcasts today.<br>WhatsApp blocks numbers that send high volumes of identical messages. Try again tomorrow.`,
      });
      return;
    }
    const hasVariable = /\{\s*(discount|expiry)\s*\}/i.test(body);
    const warnings = [];
    if (!isUtility && recipients.length > remainingToday) {
      warnings.push(`Up to <strong>${remainingToday}</strong> sends will go through today — the broadcast stops automatically when the ${capLimit}/day send cap is hit. Skipping is free and doesn't count.`);
    }
    if (isUtility && (sentToday + recipients.length) > capLimit) {
      warnings.push(`You've already sent <strong>${sentToday}</strong> reminders today and this run adds <strong>${recipients.length}</strong> more — over the soft cap of ${capLimit}/day. Consider splitting into two sessions a few hours apart.`);
    }
    if (!personalised && !hasVariable) {
      warnings.push(`Your message is byte-identical for every recipient. WhatsApp's spam filter looks for this — insert <code>{name}</code> to personalise.`);
    }
    // Don't truncate the queue up-front — skips should never eat into the
    // 25/day cap. Let every selected recipient surface in the batch; the
    // per-iteration guard in runNextInQueue() stops the run the moment
    // actual sends (bumpSentToday) hit the cap.
    const queuedCount = recipients.length;
    const cooldownNote = isUtility
      ? `one at a time with a ${cooldownMs/1000}s cooldown between sends (soft cap ${capLimit}/day for reminders).`
      : `one at a time with a ${cooldownMs/1000}s cooldown between sends. The ${capLimit}/day cap counts sends only — skips are free.`;
    const confirm = await Swal.fire({
      title: 'Start broadcast?',
      html: `You're about to send this message to <strong>${queuedCount}</strong> recipient(s), ${cooldownNote}
             ${personalised ? '<br><br><i class="fas fa-user"></i> <em>Each message is personalised with the recipient\'s first name.</em>' : ''}
             ${warnings.length ? '<hr><div style="text-align:left;color:#b45309"><i class="fas fa-triangle-exclamation"></i> ' + warnings.join('<br><br><i class="fas fa-triangle-exclamation"></i> ') + '</div>' : ''}`,
      showCancelButton: true,
      confirmButtonText: 'Start',
    });
    if (!confirm.isConfirmed) return;
    // No pre-truncation — the per-iteration cap check in runNextInQueue
    // stops cleanly once actual sends reach the daily cap.
    saveQueue({ body, imageUrl, recipients, index: 0, segment });
    runNextInQueue();
  });

  // Initial load — customers + last-order map for win-back segments.
  window.bbBusy('Loading customers…');
  try {
    const [map, lastOrderByPhone] = await Promise.all([
      isManager ? loadExpiringOfferCustomers(db) : loadCustomers(db),
      isManager ? Promise.resolve(new Map()) : loadLastOrderByPhone(db),
    ]);
    customers = Array.from(map.values()).map(c => {
      const lastMs = lastOrderByPhone.get(c.phone) ?? null;
      const daysAgo = calendarDaysAgo(lastMs);
      return {
        phone: c.phone,
        name: c.name || '',
        address: c.address || '',
        not_interested: !!c.not_interested,
        lastOrderAt: lastMs,
        daysAgo,
        active_offer_amount: c.active_offer_amount,
        active_offer_valid_until: c.active_offer_valid_until,
      };
    });
  } finally {
    window.bbDone();
  }
  // Hydrate from the persistent deep-history cache (if any) so "Lost 60d+"
  // shows real "Ordered Nd ago" labels on every open without a click, and
  // the status badge surfaces when the cache was last refreshed. The latch
  // is deliberately left false here — the admin's next click on the "Lost
  // 60d+" chip is the explicit signal to refresh the cache.
  const hydrated = readDeepCache();
  if (hydrated) {
    applyDeepMap(hydrated.map);
    renderDeepCacheStatus(hydrated.t);
  }
  updatePreview();
  updateSegments();
  renderList();
  updateSelInfo();
  updateStats();

  // If a queue from a prior gesture is still pending (admin tabbed back from
  // WhatsApp), pick up where we left off.
  if (loadQueue()) runNextInQueue();
}

async function runNextInQueue() {
  const q = loadQueue();
  if (!q) return;
  if (q.index >= q.recipients.length) {
    clearQueue();
    Swal.fire({ icon: 'success', title: 'Broadcast complete', text: 'All selected recipients have been sent.' });
    return;
  }
  // Utility reminders (offer-expiring) use lighter guard-rails: 5s cooldown
  // and a soft 50/day cap that's a warning, not a block. Promo broadcasts
  // use the strict 20s / hard 25/day cap.
  const isUtility = (q.segment === 'expiring');
  const capLimit = isUtility ? UTILITY_DAILY_CAP : DAILY_CAP;
  const capKey = isUtility ? UTILITY_CAP_KEY : CAP_KEY;
  const cooldownMs = isUtility ? UTILITY_COOLDOWN_MS : COOLDOWN_MS;
  // Hard-block mid-run only for promo broadcasts. Utility runs are allowed
  // to continue past the soft cap — the admin already saw the warning.
  if (!isUtility && readSentToday(capKey) >= capLimit) {
    clearQueue();
    Swal.fire({
      icon: 'warning',
      title: 'Daily cap reached',
      text: `Stopped at ${capLimit} sends for today. Resume tomorrow.`,
    });
    return;
  }
  const r = q.recipients[q.index];
  const remaining = q.recipients.length - q.index;
  // Live cap tracker so the admin can see how many real sends they've done
  // today vs the daily cap — skips do NOT advance this counter.
  const sentNow = readSentToday(capKey);
  // Cooldown gate: if we sent one less than cooldownMs ago, hold the Swal
  // open with a countdown before enabling "Send". Prevents the rapid-fire
  // sequential wa.me pattern that trips WhatsApp velocity checks.
  const now = Date.now();
  const waitMs = Math.max(0, cooldownMs - (now - (q.lastSentAt || 0)));
  // Build personalised message for this recipient. Old queues (created before
  // {name} support) carry a pre-built `message` string — honour that as-is.
  const finalMessage = (typeof q.body === 'string')
    ? buildMessage(q.body, q.imageUrl || '', { name: r.name, discount: r.discount, expiry: r.expiry })
    : (q.message || '');
  const headerName = displayName(r.name);
  const res = await Swal.fire({
    title: `Send to ${headerName}`,
    html: `
      <div class="bb-bc__swal">
        <div class="bb-bc__swal-who">
          <strong>${escapeHtml(r.name || headerName)}</strong>
          <code>${escapeHtml(r.phone)}</code>
        </div>
        <div class="bb-bc__swal-count">${remaining} of ${q.recipients.length} in queue · ${sentNow}/${capLimit} sent today</div>
        <pre class="bb-bc__swal-msg">${escapeHtml(finalMessage)}</pre>
      </div>
    `,
    showCancelButton: true,
    showDenyButton: true,
    confirmButtonText: '<i class="fab fa-whatsapp"></i> Send via WhatsApp',
    denyButtonText: 'Skip',
    cancelButtonText: 'Stop broadcast',
    width: 560,
    didOpen: (modal) => {
      if (waitMs <= 0) return;
      const confirmBtn = Swal.getConfirmButton();
      if (!confirmBtn) return;
      const originalHtml = confirmBtn.innerHTML;
      confirmBtn.disabled = true;
      let left = Math.ceil(waitMs / 1000);
      confirmBtn.innerHTML = `<i class="far fa-clock"></i> Wait ${left}s`;
      const timer = setInterval(() => {
        left -= 1;
        if (left <= 0) {
          clearInterval(timer);
          confirmBtn.disabled = false;
          confirmBtn.innerHTML = originalHtml;
        } else {
          confirmBtn.innerHTML = `<i class="far fa-clock"></i> Wait ${left}s`;
        }
      }, 1000);
      // Cancel the timer if the modal is dismissed early.
      const obs = new MutationObserver(() => {
        if (!document.body.contains(modal)) { clearInterval(timer); obs.disconnect(); }
      });
      obs.observe(document.body, { childList: true, subtree: true });
    },
  });
  if (res.isConfirmed) {
    q.index += 1;
    q.lastSentAt = Date.now();
    saveQueue(q);
    const totalToday = bumpSentToday(capKey);
    if (!isUtility && totalToday >= capLimit) {
      // Trim the rest of the queue so the next tick stops cleanly with the
      // cap message instead of silently losing the remaining recipients.
      // Utility runs don't trim — soft cap already warned the admin.
      q.recipients.length = q.index;
      saveQueue(q);
    }
    // Resume the queue automatically when the admin returns to the tab. On
    // mobile (especially iOS Safari) the bfcache restores the page without
    // re-running renderBroadcast's bootstrap, so without this listener the
    // next recipient's Swal never appears and the broadcast appears stuck
    // after the first contact. visibilitychange covers the foreground hop;
    // pageshow with persisted=true covers the bfcache restore. A small delay
    // lets the tab finish transitioning before the next Swal opens.
    try {
      const onReturn = () => {
        if (document.visibilityState !== 'visible') return;
        document.removeEventListener('visibilitychange', onReturn);
        window.removeEventListener('pageshow', onReturn);
        setTimeout(() => { runNextInQueue(); }, 250);
      };
      document.addEventListener('visibilitychange', onReturn);
      window.addEventListener('pageshow', onReturn);
    } catch (e) { /* listener attach must never block the send */ }
    const waUrl = 'https://wa.me/91' + r.phone + '?text=' + encodeURIComponent(finalMessage);
    try { navigator.clipboard && navigator.clipboard.writeText(finalMessage).catch(() => {}); } catch (e) {}
    try { window.location.href = waUrl; return; } catch (e) {}
    try { window.location.assign(waUrl); return; } catch (e) {}
    try { window.open(waUrl, '_self'); return; } catch (e) {}
    try { window.open(waUrl, '_blank'); return; } catch (e) {}
    return;
  }
  if (res.isDenied) {
    q.index += 1;
    saveQueue(q);
    runNextInQueue();
    return;
  }
  clearQueue();
}
