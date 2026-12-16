import { getDb as getDbBase, getAuthInstance as getAuthBase, COL } from '../firebase-config.js';

const APP_NAME = 'bankibites-admin';
const getDb = () => getDbBase(APP_NAME);
const getAuthInstance = () => getAuthBase(APP_NAME);
import {
  GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged,
} from 'https://www.gstatic.com/firebasejs/9.20.0/firebase-auth.js';
import { doc, getDoc, collection, query, where, limit, getDocs, getDocsFromServer } from 'https://www.gstatic.com/firebasejs/9.20.0/firebase-firestore.js';

import { renderPartners } from './partners.js';
import { renderOrders }   from './orders.js';
import { renderStaff }    from './staff.js';
import { renderDashboard } from './dashboard.js';
import { renderBroadcast, hasPendingBroadcast } from './broadcast.js';
import { renderCustomers } from './customers-tab.js';
import { renderReport }    from './report.js';
import { renderGrocery }   from './grocery.js';
import { renderSettings }  from './settings.js';
import { initNotifySync } from '../notify-sync.js';
import { initNotifyServerIndicator } from './notify-server-indicator.js';

const $ = sel => document.querySelector(sel);

// Global busy overlay — used by every Firestore write/action-read in admin
// so users always see a spinner during DB I/O instead of a frozen UI.
// Pages share SweetAlert2 (loaded in admin/index.html), so we piggy-back on
// its dialog. Window-attached so submodules (orders.js, staff.js, etc.) can
// call it without an explicit import.
// Race guard: Swal.fire() opens the modal asynchronously. When the awaited
// work finishes faster than the modal renders, bbDone can fire *before* the
// modal is on-screen — leaving a stuck black backdrop after the work is done.
// The token lets a "done before open" call cancel the modal from inside didOpen.
let _bbBusyToken = 0;
window.bbBusy = function (message = 'Working…') {
  if (!window.Swal) return;
  const token = ++_bbBusyToken;
  Swal.fire({
    title: message,
    allowOutsideClick: false,
    allowEscapeKey: false,
    showConfirmButton: false,
    didOpen: () => {
      Swal.showLoading();
      if (_bbBusyToken !== token) Swal.close();
    },
  });
};
window.bbDone = function () {
  if (!window.Swal) return;
  _bbBusyToken++;
  if (Swal.isVisible && Swal.isVisible()) Swal.close();
};

const authLoading = $('#authLoading');
const authGate = $('#authGate');
const appShell = $('#appShell');
const authError = $('#authError');

function showSignIn() {
  if (authLoading) authLoading.hidden = true;
  authGate.hidden = false;
  appShell.hidden = true;
}
function showShell() {
  if (authLoading) authLoading.hidden = true;
  authGate.hidden = true;
  appShell.hidden = false;
}

let currentUser = null;
let currentRole = null;
let renderedTabs = {};

// ── BankiMart grocery maintenance flag ───────────────────────────────
// Reads the admin-controlled maintenance flag from Firestore at
// `bankibites_meta/bankimart_maintenance`. When enabled, admin panel:
//   • The Dashboard hides the Food/Grocery source toggle (forces Food).
//   • The Grocery tab replaces its Orders/Runs sub-views with a status
//     card so admin can only toggle the flag back off — no risk of
//     acting on stale in-flight orders.
// Cached per tab-session; call `invalidateGroceryMaintenance()` after
// admin writes so the very next check sees the new state.
let _bbGroceryMaintenanceCache = null;
async function fetchGroceryMaintenance() {
  if (_bbGroceryMaintenanceCache !== null) return _bbGroceryMaintenanceCache;
  try {
    const db = await getDb();
    const { doc: docFn, getDoc } = await import('https://www.gstatic.com/firebasejs/9.20.0/firebase-firestore.js');
    const snap = await getDoc(docFn(db, COL.META, 'bankimart_maintenance'));
    _bbGroceryMaintenanceCache = snap.exists() && snap.data().enabled === true;
  } catch (err) {
    console.warn('[admin] maintenance flag fetch failed:', err.message);
    _bbGroceryMaintenanceCache = false;
  }
  return _bbGroceryMaintenanceCache;
}
function invalidateGroceryMaintenance() { _bbGroceryMaintenanceCache = null; }
window.bbGroceryMaintenance = fetchGroceryMaintenance;
window.bbGroceryMaintenanceInvalidate = invalidateGroceryMaintenance;

// Live-subscribe to the maintenance doc so the Grocery tab hides / shows
// the instant admin flips the switch (from this tab or another). Called
// once per session after auth.
let _groceryTabUnsub = null;
async function subscribeGroceryMaintenance(db) {
  if (_groceryTabUnsub) return;
  try {
    const { doc: docFn, onSnapshot } = await import('https://www.gstatic.com/firebasejs/9.20.0/firebase-firestore.js');
    _groceryTabUnsub = onSnapshot(docFn(db, COL.META, 'bankimart_maintenance'), snap => {
      const off = snap.exists() && snap.data().enabled === true;
      _bbGroceryMaintenanceCache = off;
      const groceryBtn = document.getElementById('tab-btn-grocery');
      if (groceryBtn) groceryBtn.hidden = off;
      // If the currently-active tab was Grocery and admin just took the
      // storefront offline, bounce back to Dashboard so admin isn't left
      // staring at a hidden tab's stale content.
      if (off && groceryBtn?.classList.contains('active')) {
        activateTab('dashboard');
      }
    }, err => {
      console.warn('[admin] maintenance flag subscribe failed:', err.message);
    });
  } catch (err) {
    console.warn('[admin] maintenance flag subscribe init failed:', err.message);
  }
}

// ── Sidebar collapse / expand ────────────────────────────────────────
// Persists across sessions via localStorage. Runs synchronously so the
// initial paint uses the correct width (avoids a flash of expanded
// sidebar on reload when the user last had it collapsed).
const SIDEBAR_LS_KEY = 'bb_admin_sidebar_collapsed';
try {
  if (localStorage.getItem(SIDEBAR_LS_KEY) === '1') {
    document.body.classList.add('sidebar-collapsed');
  }
} catch {}
function toggleSidebar(forceCollapsed) {
  const willCollapse = typeof forceCollapsed === 'boolean'
    ? forceCollapsed
    : !document.body.classList.contains('sidebar-collapsed');
  document.body.classList.toggle('sidebar-collapsed', willCollapse);
  try { localStorage.setItem(SIDEBAR_LS_KEY, willCollapse ? '1' : '0'); } catch {}
}
document.addEventListener('DOMContentLoaded', () => {
  const collapseBtn = document.getElementById('sidebarCollapseBtn');
  const expandBtn = document.getElementById('sidebarExpandBtn');
  if (collapseBtn) collapseBtn.addEventListener('click', () => toggleSidebar());
  if (expandBtn) expandBtn.addEventListener('click', () => toggleSidebar(false));
});

(async function init() {
  try {
    const auth = await getAuthInstance();

    $('#googleSignInBtn').addEventListener('click', async () => {
      authError.hidden = true;
      try {
        await signInWithPopup(auth, new GoogleAuthProvider());
      } catch (e) {
        authError.textContent = (e.code ? e.code + ': ' : '') + (e.message || 'Sign-in failed.');
        authError.hidden = false;
      }
    });

    $('#signOutBtn').addEventListener('click', async () => {
      await signOut(auth);
      location.reload();
    });

    window.addEventListener('beforeunload', () => console.warn('[admin] page is about to unload'));

    onAuthStateChanged(auth, async user => {
      console.log('[admin] auth state changed:', user?.email, user?.uid, 'at', new Date().toISOString());
      if (!user) {
        currentUser = null;
        showSignIn();
        return;
      }
      let isManager = false;
      try {
        const token = await user.getIdTokenResult(true);
        isManager = token.claims.manager === true || token.claims.role === 'manager';
      } catch (err) {
        console.warn('[admin] manager role claim lookup failed', err);
      }

      // Check the manager UID registry first. Some rules intentionally let
      // managers use the registry only inside other rules, not read it directly.
      let managerRegistryReadFailed = false;
      if (!isManager) {
        try {
          const managerDoc = await getDoc(doc(await getDb(), COL.META, 'managers'));
          const managerUids = managerDoc.exists() ? (managerDoc.data().uids || []) : [];
          isManager = managerUids.includes(user.uid);
        } catch (err) {
          managerRegistryReadFailed = true;
          console.warn('[admin] manager UID lookup unavailable', err);
        }
      }

      let admins;
      let allowedUids = [];
      let isAdmin = false;
      if (!isManager) {
        try {
          admins = await getDoc(doc(await getDb(), COL.META, 'admins'));
          allowedUids = admins.exists() ? (admins.data().uids || []) : [];
          isAdmin = allowedUids.includes(user.uid);
        } catch (err) {
          console.error('[admin] admins doc fetch failed', err);
          // Firestore rules can allow all managers to read Orders without
          // granting them direct reads of either role registry document.
          try {
            await getDocsFromServer(query(collection(await getDb(), COL.ORDERS), limit(1)));
            isManager = true;
          } catch (probeErr) {
            console.warn('[admin] manager Orders access probe failed', probeErr);
          }
          if (!isManager) {
            authError.textContent = `Access check failed (${err.code || 'permission-denied'}). Give managers a Firebase manager custom claim, or allow them to read bankibites_meta/managers or query bankibites_orders under the manager rule.`;
            authError.hidden = false;
            showSignIn();
            await signOut(auth);
            return;
          }
        }
      }
      // When the admin registry is readable but this UID is not an admin,
      // the allowed Orders query can identify managers whose registry is
      // intentionally unreadable to clients.
      if (!isAdmin && !isManager && managerRegistryReadFailed) {
        try {
          await getDocsFromServer(query(collection(await getDb(), COL.ORDERS), limit(1)));
          isManager = true;
        } catch (err) {
          console.warn('[admin] manager Orders access probe failed', err);
        }
      }
      window.__bbAdminUids = new Set(allowedUids);
      console.log('[admin] my uid:', user.uid, '| role:', isAdmin ? 'admin' : isManager ? 'manager' : 'unauthorised');
      if (!isAdmin && !isManager) {
        authError.innerHTML = `
          Account <strong>${user.email}</strong> is not authorised.<br>
          <small>Your UID: <code>${user.uid}</code></small><br>
          <small>Allowlist: <code>${JSON.stringify(allowedUids)}</code></small>
        `;
        authError.hidden = false;
        showSignIn();
        await signOut(auth);
        return;
      }
      currentUser = user;
      currentRole = isAdmin ? 'admin' : 'manager';
      window.__bbAdminRole = currentRole;
      document.body.classList.toggle('manager-view', !isAdmin);
      const roleLabel = document.getElementById('topbarRoleLabel');
      if (roleLabel) roleLabel.textContent = isAdmin ? 'Admin' : 'Manager';
      // Keep the full email in the hidden span for a11y + anything that reads
      // it programmatically; show just the first letter in the avatar + full
      // email on hover and in the account popup.
      $('#userEmail').textContent = user.email;
      const letter = (user.displayName || user.email || '?').trim()[0] || '?';
      const avatarBtn    = $('#userAvatar');
      const avatarLetter = $('#userAvatarLetter');
      if (avatarLetter) avatarLetter.textContent = letter.toUpperCase();
      if (avatarBtn) {
        avatarBtn.title = user.email;
        avatarBtn.setAttribute('aria-label', `Signed in as ${user.email}`);
        avatarBtn.onclick = () => {
          if (typeof Swal === 'undefined') { alert(`Signed in as ${user.email}`); return; }
          Swal.fire({
            icon: 'info',
            title: 'Signed in',
            html: `<div style="text-align:center;">
                     <div style="margin:6px 0 10px 0;">
                       <span style="display:inline-flex;align-items:center;justify-content:center;
                                    width:56px;height:56px;border-radius:50%;
                                    background:linear-gradient(135deg,#FF6B35 0%,#E07A1F 100%);
                                    color:#fff;font-weight:800;font-size:22px;">
                         ${letter.toUpperCase()}
                       </span>
                     </div>
                     <div style="font-size:13px;word-break:break-all;">${user.email}</div>
                   </div>`,
            confirmButtonText: 'Close',
            confirmButtonColor: '#FF6B35',
          });
        };
      }
      showShell();
      if (!isAdmin) {
        // Managers can see the status indicator, but its config read remains
        // governed by Firestore rules and may be unavailable on their device.
        try { initNotifySync(await getDb()); } catch {}
        initNotifyServerIndicator();
        activateTab(hasPendingBroadcast() ? 'broadcast' : 'orders');
        return;
      }
      // Start pulling the notification-server config from Firestore so the
      // top-bar status indicator has credentials to ping with. The orders.js
      // tab also calls initNotifySync when it mounts, but we start it here
      // so the indicator works even before Orders is opened.
      try { initNotifySync(await getDb()); } catch {}
      initNotifyServerIndicator();
      // Live-hide the Grocery tab whenever the storefront is in maintenance.
      // Admin toggles the flag from Partners → BankiMart card; this listener
      // mirrors any change (from this tab or another) instantly.
      subscribeGroceryMaintenance(await getDb());
      // Ask once for browser-notification permission so we can alert on
      // new orders when this tab is backgrounded. Silent if already
      // granted/denied — no fallback prompt.
      if ('Notification' in window && Notification.permission === 'default') {
        try { Notification.requestPermission(); } catch {}
      }
      // Land on Orders when there are active deliveries to triage; otherwise
      // open the Dashboard for a high-level read of the business.
      const landing = hasPendingBroadcast()
        ? 'broadcast'
        : await pickLandingTab(await getDb());
      activateTab(landing);
    });

    document.querySelectorAll('.tab-btn').forEach(btn => {
      btn.addEventListener('click', () => activateTab(btn.dataset.tab));
    });

  } catch (e) {
    authError.textContent = 'Initialisation failed: ' + e.message;
    authError.hidden = false;
    showSignIn();
  }
})();

async function pickLandingTab(db) {
  // "Active" = anything not yet delivered or cancelled. We probe each non-terminal
  // status with a 1-doc limit query so we bail out as soon as the first match is
  // found — no full collection scan.
  const ACTIVE = ['new', 'assigned', 'out_for_delivery'];
  try {
    for (const s of ACTIVE) {
      const snap = await getDocs(query(collection(db, COL.ORDERS), where('status', '==', s), limit(1)));
      if (!snap.empty) return 'orders';
    }
  } catch (err) {
    console.warn('[admin] landing-tab probe failed, defaulting to dashboard:', err.message);
  }
  return 'dashboard';
}

async function activateTab(name) {
  if (currentRole === 'manager' && !['orders', 'partners', 'staff', 'report', 'broadcast', 'settings'].includes(name)) name = 'orders';
  document.body.classList.toggle('manager-delivery-active', currentRole === 'manager' && name === 'staff');
  document.querySelectorAll('.tab-btn').forEach(b => {
    const isActive = b.dataset.tab === name;
    b.classList.toggle('active', isActive);
    b.setAttribute('aria-selected', isActive ? 'true' : 'false');
  });
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `tab-${name}`));
  const panel = document.getElementById(`tab-${name}`);
  if (renderedTabs[name]) return;
  renderedTabs[name] = true;
  try {
    const db = await getDb();
    if (name === 'dashboard') await renderDashboard(panel, db, APP_NAME);
    if (name === 'orders')    await renderOrders(panel, db, APP_NAME);
    if (name === 'partners')  await renderPartners(panel, db, APP_NAME);
    if (name === 'staff')     await renderStaff(panel, db, APP_NAME);
    if (name === 'customers') await renderCustomers(panel, db, APP_NAME);
    if (name === 'broadcast') await renderBroadcast(panel, db, APP_NAME);
    if (name === 'report')    await renderReport(panel, db, APP_NAME);
    if (name === 'grocery')   await renderGrocery(panel, db, APP_NAME);
    if (name === 'settings')  await renderSettings(panel, db, APP_NAME);
  } catch (err) {
    renderedTabs[name] = false;
    console.error(`[admin] ${name} tab failed to load`, err);
    const message = document.createElement('p');
    message.className = 'alert alert-danger';
    message.setAttribute('role', 'alert');
    message.textContent = `Couldn't load ${name}: ${err.message || 'Unknown error'}`;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'btn btn-sm btn-outline-primary';
    retry.textContent = 'Retry';
    retry.addEventListener('click', () => activateTab(name));
    panel.replaceChildren(message, retry);
  }
}
