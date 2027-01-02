import { COL } from '../firebase-config.js';
import {
  collection, addDoc, query, orderBy, onSnapshot, doc, getDoc, getDocs,
  setDoc, updateDoc, deleteDoc, serverTimestamp, Timestamp, increment, arrayUnion,
} from 'https://www.gstatic.com/firebasejs/9.20.0/firebase-firestore.js';
import {
  fmtDate, fmtDateTime, fmtTimeLabel, normalisePhone, buildWaUrl, toDateSafe, displayName, wirePhoneInput, wirePlaceAutocomplete,
} from './analytics.js';
import { openTripEditModal } from './trips.js';

// Filter dropdown. Each option matches against the booking's status (+ paid for
// the payment-specific options). Default is "New" — that's the inbox-style
// view admin needs first thing every day.
const STATUS_FILTERS = [
  { key: 'new',         label: 'New',                match: b => (b.status || 'new') === 'new' || b.status === 'confirmed' },
  { key: 'allocated',   label: 'Allocated',          match: b => b.status === 'allocated' },
  { key: 'trip_done',   label: 'Trip Completed',     match: b => b.status === 'completed' },
  { key: 'paid',        label: 'Payment Completed',  match: b => b.status === 'completed' && getPayment(b).status === 'paid' },
  { key: 'partial',     label: 'Payment Partial',    match: b => b.status === 'completed' && getPayment(b).status === 'partial' },
  { key: 'unpaid',      label: 'Payment Pending',    match: b => b.status === 'completed' && getPayment(b).status === 'unpaid' },
  { key: 'all',         label: 'All',                match: () => true },
];
const FUEL_TYPES = ['CNG', 'Petrol', 'Diesel'];

function hasFuelDetails(fuel) {
  return !!(fuel && (fuel.type || fuel.qty != null || fuel.cost != null));
}

function formatFuel(fuel) {
  if (!hasFuelDetails(fuel)) return '';
  const parts = [];
  if (fuel.type) parts.push(escapeHtml(fuel.type));
  if (fuel.qty != null) parts.push(`${escapeHtml(String(fuel.qty))} L / kg`);
  if (fuel.cost != null) parts.push(`₹${escapeHtml(String(fuel.cost))}`);
  return parts.join(' · ') || 'Details recorded';
}

// Normalises paid/partial/unpaid across legacy + new docs. Legacy docs only
// have a `paid: boolean`; new docs also carry `paymentStatus` + `collectedAmount`.
// Returns derived { status, received, outstanding } so KPIs/referrals don't have
// to branch on the schema.
export function getPayment(b) {
  const fare = Number(b.fare || 0);
  let status = b.paymentStatus;
  if (!status) status = b.paid ? 'paid' : 'unpaid';
  if (status === 'paid')    return { status, received: fare, outstanding: 0 };
  if (status === 'partial') {
    const collected = Math.max(0, Math.min(fare, Number(b.collectedAmount || 0)));
    return { status, received: collected, outstanding: Math.max(0, fare - collected) };
  }
  return { status: 'unpaid', received: 0, outstanding: fare };
}

export async function renderBookings(ctx) {
  const { panel, db } = ctx;

  panel.innerHTML = `
    <div class="av-toolbar">
      <div class="av-toolbar__left">
        <button id="bk-new" class="btn-an btn-an-sm av-toolbar__btn">
          <i class="fas fa-plus" aria-hidden="true"></i>
          <span class="av-toolbar__btn-text">Add booking</span>
          <span class="av-toolbar__count" id="bk-count" aria-live="polite" aria-atomic="true"></span>
        </button>
      </div>
      <div class="av-toolbar__right">
        <label for="bk-filter" class="sr-only">Filter by status</label>
        <select id="bk-filter" class="f-select av-toolbar__select">
          ${STATUS_FILTERS.map(f => `<option value="${f.key}">${f.label}</option>`).join('')}
        </select>
      </div>
    </div>
    <div id="bk-list" class="row-list"></div>
  `;

  const filterSelect = panel.querySelector('#bk-filter');
  const list = panel.querySelector('#bk-list');
  const count = panel.querySelector('#bk-count');
  let activeFilter = 'all';
  let bookings = [];
  let tripsById = {};

  filterSelect.value = activeFilter;
  filterSelect.addEventListener('change', () => {
    activeFilter = filterSelect.value;
    render();
  });

  list.innerHTML = `<div class="empty"><i class="fas fa-spinner fa-spin"></i> Loading bookings…</div>`;
  const qRef = query(collection(db, COL.BOOKINGS), orderBy('createdAt', 'desc'));
  onSnapshot(qRef, snap => {
    bookings = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    render();
  }, err => {
    list.innerHTML = `<div class="empty"><i class="fas fa-triangle-exclamation"></i> ${err.message}</div>`;
  });

  // Fuel is recorded on the trip document. Keep a live lookup so a tied
  // booking can show those details without leaving the bookings section.
  onSnapshot(collection(db, COL.TRIPS), snap => {
    tripsById = Object.fromEntries(snap.docs.map(d => [d.id, d.data()]));
    render();
  }, err => {
    console.error('Could not load trip fuel details for bookings:', err);
  });

  panel.querySelector('#bk-new').addEventListener('click', () => openBookingModal(db, null));

  function render() {
    const f = STATUS_FILTERS.find(x => x.key === activeFilter) || STATUS_FILTERS[0];
    const rows = bookings.filter(b => f.match(b)).sort(byBookingDateDesc);
    count.textContent = rows.length ? `· ${rows.length}` : '';
    if (!rows.length) {
      list.innerHTML = `<div class="empty"><i class="far fa-calendar"></i> No bookings in this view.</div>`;
      return;
    }
    list.innerHTML = rows.map(b => renderRow(b, tripsById)).join('');
    list.querySelectorAll('[data-action]').forEach(el => {
      el.addEventListener('click', () => handleAction(db, el.dataset.action, el.dataset.id, bookings, tripsById));
    });
  }
}

// Sort by scheduled booking date/time (desc). Undated rows sink to the bottom.
// Tiebreaker: createdAt desc so same-day/same-time rows keep a stable order.
function byBookingDateDesc(a, b) {
  const ad = a.date || '';
  const bd = b.date || '';
  if (ad !== bd) {
    if (!ad) return 1;
    if (!bd) return -1;
    return bd.localeCompare(ad);
  }
  const at = a.time || '';
  const bt = b.time || '';
  if (at !== bt) return bt.localeCompare(at);
  const ac = a.createdAt && typeof a.createdAt.toMillis === 'function' ? a.createdAt.toMillis() : 0;
  const bc = b.createdAt && typeof b.createdAt.toMillis === 'function' ? b.createdAt.toMillis() : 0;
  return bc - ac;
}

function renderRow(b, tripsById = {}) {
  const status = b.status || 'new';
  const customer = b.customer || {};
  const dest = b.destination ? `→ ${escapeHtml(b.destination)}` : '';
  const allocated = b.allocatedDriver && b.allocatedDriver.name
    ? `<div><b>Driver</b> ${escapeHtml(b.allocatedDriver.name)}${b.allocatedDriver.phone ? ' · ' + escapeHtml(b.allocatedDriver.phone) : ''}</div>` : '';
  const vehicleLine = b.allocatedVehicle && b.allocatedVehicle.number
    ? `<div><b>Vehicle</b> ${escapeHtml(b.allocatedVehicle.number)}${b.allocatedVehicle.model ? ' · ' + escapeHtml(b.allocatedVehicle.model) : ''}</div>` : '';
  const trip = b.tripId ? tripsById[b.tripId] : null;
  const fuel = hasFuelDetails(b.fuel) ? b.fuel : (trip && trip.fuel);
  const fuelLine = hasFuelDetails(fuel)
    ? `<div><b>Fuel</b> ${formatFuel(fuel)}</div>`
    : (b.tripId ? '<div><b>Fuel</b> Not recorded</div>' : '');

  // Customer-gated actions: Confirm + Allocate only appear once a phone is on file.
  const hasCustomer = !!(customer.phone);
  const isActive = status !== 'completed' && status !== 'cancelled';
  const showConfirm  = hasCustomer && isActive && status === 'new';
  const showAllocate = hasCustomer && isActive && (status === 'new' || status === 'confirmed' || status === 'allocated');
  const allocLabel   = status === 'allocated' ? 'Re-allocate' : 'Allocate';
  const allocIcon    = status === 'allocated' ? 'fa-rotate'   : 'fa-id-card';

  return `
  <div class="row-card">
    <div class="row-top">
      <div class="flex-row flex-grow">
        <strong>${escapeHtml(fmtDate(b.date))}</strong>
        <span class="text-muted-an">${escapeHtml(fmtTimeLabel(b.time))}</span>
        <span class="text-muted-an">· ${escapeHtml(b.passengers || '?')} pax</span>
      </div>
      <div class="flex-row" style="gap:6px;">
        <span class="chip ${status}">${labelFor(status)}</span>
        ${b.tripId ? `<button type="button" class="chip chip-button in_progress" data-action="open-trip" data-id="${escapeAttr(b.tripId)}" title="Tied trip — click to edit" aria-label="Tied trip, click to edit"><i class="fas fa-link" aria-hidden="true"></i></button>` : `<span class="chip cancelled" title="No trip is tied to this booking" aria-label="No trip tied"><i class="fas fa-link-slash" aria-hidden="true"></i></span>`}
        ${status === 'completed' ? paymentChip(b) : ''}
      </div>
    </div>
    <div class="row-meta">
      ${dest ? `<div><b>Route</b> ${dest}</div>` : ''}
      <div><b>Customer</b> ${customer.name ? escapeHtml(customer.name) : '<i class="text-muted-an">unidentified</i>'}${customer.phone ? ' · ' + escapeHtml(customer.phone) : ''}</div>
      ${allocated}
      ${vehicleLine}
      ${fuelLine}
      ${b.fare ? `<div><b>Fare</b> ₹${escapeHtml(String(b.fare))}${fareSuffix(b)}</div>` : ''}
      ${b.referral ? `<div><b>Referral</b> ${escapeHtml(b.referral)}</div>` : ''}
      <div><b>Source</b> ${escapeHtml(b.source || 'web')}</div>
      <div><b>Received</b> ${escapeHtml(fmtDateTime(b.createdAt))}</div>
    </div>
    <div class="row-actions">
      <button class="btn-an btn-an-outline btn-an-sm" data-action="edit" data-id="${b.id}"><i class="fas fa-pen"></i> Edit</button>
      ${!hasCustomer && isActive ? `<button class="btn-an btn-an-sm" data-action="edit" data-id="${b.id}"><i class="fas fa-user-plus"></i> Assign customer</button>` : ''}
      ${showConfirm  ? `<button class="btn-an btn-an-sm"          data-action="confirm"  data-id="${b.id}"><i class="fab fa-whatsapp"></i> Confirm</button>` : ''}
      ${showAllocate ? `<button class="btn-an btn-an-sm"          data-action="allocate" data-id="${b.id}"><i class="fas ${allocIcon}"></i> ${allocLabel}</button>` : ''}
      ${status === 'allocated'   ? `<button class="btn-an btn-an-sm" data-action="share" data-id="${b.id}"><i class="fab fa-whatsapp"></i> Share</button>` : ''}
      ${status === 'completed'  ? `<button class="btn-an btn-an-sm" data-action="thankyou" data-id="${b.id}"><i class="fab fa-whatsapp"></i> Send Thank You</button>` : ''}
      ${isActive ? `<button class="btn-an btn-an-outline btn-an-sm" data-action="cancel" data-id="${b.id}"><i class="fas fa-ban"></i> Cancel</button>` : ''}
      <button class="btn-an btn-an-outline btn-an-sm" data-action="delete" data-id="${b.id}" style="margin-left:auto;" aria-label="Delete booking" title="Delete booking"><i class="fas fa-trash" aria-hidden="true"></i></button>
    </div>
  </div>
  `;
}

function labelFor(s) {
  return ({
    new: 'New', confirmed: 'Confirmed', allocated: 'Allocated',
    in_progress: 'On trip', completed: 'Completed', cancelled: 'Cancelled',
  })[s] || s;
}

function _initPay(b) {
  if (b && b.paymentStatus) return b.paymentStatus;
  if (b && b.paid) return 'paid';
  return 'unpaid';
}

function paymentChip(b) {
  const p = getPayment(b);
  if (p.status === 'paid')    return `<span class="chip completed" title="Payment received"><i class="fas fa-circle-check" aria-hidden="true"></i> Paid</span>`;
  if (p.status === 'partial') return `<span class="chip partial" title="Partial payment received"><i class="fas fa-adjust" aria-hidden="true"></i> Partial</span>`;
  return `<span class="chip cancelled" title="Payment pending"><i class="fas fa-hourglass-half" aria-hidden="true"></i> Pending</span>`;
}

function fareSuffix(b) {
  const p = getPayment(b);
  if (p.status === 'paid')    return ' · paid';
  if (p.status === 'partial') return ` · ₹${p.received} collected · ₹${p.outstanding} pending`;
  return '';
}

async function handleAction(db, action, id, bookings, tripsById = {}) {
  if (action === 'open-trip') {
    const trip = tripsById[id];
    if (!trip) {
      Swal.fire('Trip unavailable', 'The linked trip could not be found.', 'info');
      return;
    }
    return openTripEditModal(db, { id, ...trip });
  }
  const b = bookings.find(x => x.id === id);
  if (!b) return;
  try {
    if (action === 'edit') return openBookingModal(db, b);

    if (action === 'confirm')  return confirmBooking(db, b);
    if (action === 'allocate') return allocateBooking(db, b);
    if (action === 'share')    return shareDriverDetails(b);
    if (action === 'thankyou') return sendThankYou(b);

    if (action === 'cancel') {
      const r = await Swal.fire({ title: 'Cancel booking?', text: 'This sets status to cancelled.', icon: 'warning', showCancelButton: true, confirmButtonText: 'Yes, cancel' });
      if (r.isConfirmed) return setStatus(db, id, 'cancelled');
      return;
    }
    if (action === 'delete') {
      const r = await Swal.fire({ title: 'Delete booking?', text: 'This cannot be undone.', icon: 'warning', showCancelButton: true, confirmButtonText: 'Delete', confirmButtonColor: '#ef4444' });
      if (!r.isConfirmed) return;
      window.avBusy('Deleting…');
      await deleteDoc(doc(db, COL.BOOKINGS, id));
      window.avDone();
      return;
    }
  } catch (e) {
    window.avDone();
    Swal.fire('Failed', e.message || String(e), 'error');
  }
}

async function setStatus(db, id, status) {
  window.avBusy('Updating…');
  await updateDoc(doc(db, COL.BOOKINGS, id), { status, updatedAt: serverTimestamp() });
  window.avDone();
}

// ── Confirm booking: flip status + open WhatsApp to customer with confirmation ──
async function confirmBooking(db, b) {
  const phone = normalisePhone(b.customer && b.customer.phone);
  if (!phone) { Swal.fire('No phone', 'Add the customer phone first (Edit), then Confirm.', 'info'); return; }
  const dest = b.destination ? `\nDestination: ${b.destination}` : '';
  const fare = b.fare ? `\nFare: ₹${b.fare}` : '';
  const friendly = displayName(b.customer && b.customer.name);
  const text =
`Hi${friendly ? ' ' + friendly : ''}! 🚖

Your Anvisha Travels booking is confirmed:
Date: ${fmtDate(b.date)}
Time: ${fmtTimeLabel(b.time)}
Passengers: ${b.passengers}${dest}${fare}

We'll share driver details once allocated. Thank you for choosing Anvisha Travels.`;
  const r = await Swal.fire({
    title: 'Send booking confirmation?',
    html: `WhatsApp to <code>+91${phone}</code><br><br><pre style="text-align:left;white-space:pre-wrap;font-size:12px;">${escapeHtml(text)}</pre>`,
    showCancelButton: true,
    confirmButtonText: 'Confirm & WhatsApp',
  });
  if (!r.isConfirmed) return;
  window.avBusy('Saving — please wait…');
  try {
    await updateDoc(doc(db, COL.BOOKINGS, b.id), {
      status: 'confirmed',
      confirmedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    // DB save is committed. Don't close the spinner — let it stay visible
    // while the browser navigates to WhatsApp so the admin never sees a flash
    // of un-spinnered UI between save and send.
    window.location.href = buildWaUrl('91' + phone, text);
  } catch (e) {
    window.avDone();
    Swal.fire('Save failed', 'WhatsApp was not opened. Please retry. ' + (e.message || ''), 'error');
  }
}

// ── Allocate booking: pick driver + vehicle → save → open WhatsApp to driver with details ──
async function allocateBooking(db, b) {
  // Fetch drivers list
  let drivers = [];
  try {
    const meta = await getDoc(doc(db, COL.META, 'drivers'));
    if (meta.exists()) {
      const data = meta.data();
      const uids = data.uids || [];
      const profile = data.profile || {};
      drivers = uids.map(uid => ({ uid, ...(profile[uid] || {}) }));
    }
  } catch (_) { /* swallow */ }

  if (!drivers.length) {
    Swal.fire('No drivers', 'Add drivers in the Drivers tab first.', 'info');
    return;
  }

  // Fetch vehicles — same "active + currently assigned if inactive" rule as the booking modal.
  const vehicleReg = await loadVehiclesRegistry(db);
  const currentVehicleId = (b.allocatedVehicle && b.allocatedVehicle.id) || '';
  const vehicleOptions = vehicleReg.ids
    .map(id => ({ id, ...(vehicleReg.registry[id] || {}) }))
    .filter(v => v.status !== 'inactive' || v.id === currentVehicleId);
  if (currentVehicleId && !vehicleOptions.some(v => v.id === currentVehicleId)) {
    const snap = b.allocatedVehicle || {};
    vehicleOptions.unshift({
      id: currentVehicleId,
      number: snap.number || currentVehicleId,
      model: snap.model || '',
      status: 'removed',
    });
  }

  const currentDriverUid = (b.allocatedDriver && b.allocatedDriver.uid) || '';
  const driverOptionsHtml = drivers.map(d =>
    `<option value="${escapeAttr(d.uid)}"${d.uid === currentDriverUid ? ' selected' : ''}>${escapeHtml(d.name || d.uid.slice(0,8))}${d.phone ? ' · ' + escapeHtml(d.phone) : ''}</option>`
  ).join('');

  const vehicleOptionsHtml = `
    <option value="">— Not assigned —</option>
    ${vehicleOptions.map(v => {
      const label = `${v.number || v.id}${v.model ? ' · ' + v.model : ''}${v.status === 'inactive' ? ' · inactive' : ''}`;
      return `<option value="${escapeAttr(v.id)}"${v.id === currentVehicleId ? ' selected' : ''}>${escapeHtml(label)}</option>`;
    }).join('')}
  `;

  const r = await Swal.fire({
    title: 'Allocate trip',
    html: `
      <div style="text-align:left;">
        <p class="text-muted-an" style="font-size:13px;">Pick a driver and the vehicle for this trip. The driver will receive the booking details on WhatsApp.</p>
        <label class="f-label" for="al-driver">Driver</label>
        <select id="al-driver" class="f-select" style="margin-bottom:10px;">${driverOptionsHtml}</select>
        <label class="f-label" for="al-vehicle">Vehicle <span class="text-muted-an" style="font-weight:400;">— optional</span></label>
        <select id="al-vehicle" class="f-select">${vehicleOptionsHtml}</select>
        ${vehicleOptions.length === 0 ? `<div class="text-muted-an" style="font-size:12px; margin-top:4px;">Add vehicles in the Vehicles tab to assign one here.</div>` : ''}
      </div>
    `,
    showCancelButton: true,
    confirmButtonText: 'Allocate & WhatsApp',
    preConfirm: () => {
      const uid = document.getElementById('al-driver').value;
      const d = drivers.find(x => x.uid === uid);
      if (!d) { Swal.showValidationMessage('Pick a driver'); return false; }
      const vehicleId = document.getElementById('al-vehicle').value;
      let vehicle = null;
      if (vehicleId) {
        const vr = vehicleReg.registry[vehicleId];
        if (vr) {
          vehicle = {
            id: vehicleId,
            number: vr.number || null,
            type: vr.type || null,
            model: vr.model || null,
            capacity: vr.capacity != null ? vr.capacity : null,
          };
        } else if (vehicleId === currentVehicleId && b.allocatedVehicle) {
          vehicle = b.allocatedVehicle;
        }
      }
      return { driver: d, vehicle };
    },
  });
  if (!r.isConfirmed) return;
  const { driver, vehicle } = r.value;
  const driverPhone = normalisePhone(driver.phone);

  window.avBusy('Saving — please wait…');
  try {
    await updateDoc(doc(db, COL.BOOKINGS, b.id), {
      status: 'allocated',
      allocatedDriver: { uid: driver.uid, name: driver.name || '', phone: driver.phone || '' },
      allocatedVehicle: vehicle,
      allocatedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (e) {
    window.avDone();
    Swal.fire('Save failed', 'Allocation not saved. WhatsApp was not opened. ' + (e.message || ''), 'error');
    return;
  }

  if (!driverPhone) {
    window.avDone();
    Swal.fire('Allocated', 'Driver has no phone on file — message not sent.', 'info');
    return;
  }
  const dest = b.destination ? `\nDestination: ${b.destination}` : '';
  const fare = b.fare ? `\nFare: ₹${b.fare}` : '';
  const custFriendly = displayName(b.customer && b.customer.name);
  const cust = custFriendly ? `\nCustomer: ${custFriendly}` : '';
  const phone = (b.customer && b.customer.phone) ? `\nCustomer phone: +91${normalisePhone(b.customer.phone)}` : '';
  const vehLine = vehicle && vehicle.number
    ? `\nVehicle: ${vehicle.number}${vehicle.model ? ' (' + vehicle.model + ')' : ''}`
    : '';
  const text =
`🚖 New trip allocated — Anvisha Travels

Date: ${fmtDate(b.date)}
Time: ${fmtTimeLabel(b.time)}
Passengers: ${b.passengers}${dest}${fare}${cust}${phone}${vehLine}

Please confirm pickup with the customer. Drive safe.`;
  // Save succeeded — spinner stays visible until the wa.me navigation kicks in.
  window.location.href = buildWaUrl('91' + driverPhone, text);
}

// ── Share driver details with the customer (post-allocation) ──
// Cab number comes from the booking's allocated vehicle (set in the booking
// modal). Falls back to "TBD" when no vehicle is attached.
async function shareDriverDetails(b) {
  if (!b.allocatedDriver || !b.allocatedDriver.uid) {
    Swal.fire('Not allocated', 'Allocate a driver first, then share their details.', 'info');
    return;
  }
  const phone = normalisePhone(b.customer && b.customer.phone);
  if (!phone) { Swal.fire('No phone', 'Customer phone is not set.', 'info'); return; }
  const friendly = displayName(b.customer && b.customer.name);
  const driverName  = b.allocatedDriver.name  || 'Your driver';
  const driverPhone = b.allocatedDriver.phone ? `+91 ${normalisePhone(b.allocatedDriver.phone)}` : '—';
  const cabNumber   = (b.allocatedVehicle && b.allocatedVehicle.number) || 'TBD';
  const text =
`Hi${friendly ? ' ' + friendly : ''}! 🚖

Your driver for ${fmtDate(b.date)} at ${fmtTimeLabel(b.time)}:

👤 *Driver:* ${driverName}
📞 *Phone:* ${driverPhone}
🚘 *Cab no:* ${cabNumber}

You can call the driver directly for any pickup-time questions. Safe travels — Team Anvisha Travels.`;
  const r = await Swal.fire({
    title: 'Share driver details?',
    html: `WhatsApp to <code>+91${phone}</code><br><br><pre style="text-align:left;white-space:pre-wrap;font-size:12px;">${escapeHtml(text)}</pre>`,
    showCancelButton: true,
    confirmButtonText: 'Send',
  });
  if (r.isConfirmed) window.location.href = buildWaUrl('91' + phone, text);
}

// ── Thank you message ──
async function sendThankYou(b) {
  const phone = normalisePhone(b.customer && b.customer.phone);
  if (!phone) { Swal.fire('No phone', 'Customer phone is not set.', 'info'); return; }
  const friendly = displayName(b.customer && b.customer.name);
  const text =
`ନମସ୍କାର${friendly ? ' ' + friendly : ''}! 🙏✨

Anvisha Travels ସହିତ ଆଜି ଯାତ୍ରା କରିଥିବାରୁ ଆପଣଙ୍କୁ ଅନେକ ଅନେକ ଧନ୍ୟବାଦ! 🚗💨

ଆପଣଙ୍କ ଯାତ୍ରା ସୁରକ୍ଷିତ ଓ ଆରାମଦାୟକ ରହିଥିଲା ବୋଲି ଆଶା କରୁଛୁ। 😊

ଆଉ ଥରେ Cab ଦରକାର ପଡ଼ିଲେ — ଆମେ ମାତ୍ର ଏକ Click ଦୂର! 📱👇

👉 https://akcreation-apps.com/anvisha-travels/

ଆପଣଙ୍କ ଆଗାମୀ ଯାତ୍ରା ପାଇଁ ଅପେକ୍ଷାରେ ରହିଲୁ। ❤️🙌

Safe travels — Team Anvisha Travels 🚕💚`;
  const r = await Swal.fire({
    title: 'Send thank-you?',
    html: `WhatsApp to <code>+91${phone}</code><br><br><pre style="text-align:left;white-space:pre-wrap;font-size:12px;">${escapeHtml(text)}</pre>`,
    showCancelButton: true,
    confirmButtonText: 'Send',
  });
  if (r.isConfirmed) window.location.href = buildWaUrl('91' + phone, text);
}

// ── Customer auto-upsert on booking save ──
async function upsertCustomerFromBooking(db, customer, bookingId) {
  if (!customer || !customer.phone) return;
  const phone = normalisePhone(customer.phone);
  if (phone.length < 10) return;
  const ref = doc(db, COL.CUSTOMERS, phone);
  const existing = await getDoc(ref);
  const data = {
    phone,
    name:    customer.name    || (existing.exists() ? existing.data().name    : null),
    address: customer.address || (existing.exists() ? existing.data().address : null),
    updatedAt: serverTimestamp(),
    lastBookingId: bookingId,
    lastBookingAt: serverTimestamp(),
  };
  if (!existing.exists()) {
    data.createdAt = serverTimestamp();
    data.bookingCount = 1;
  } else {
    data.bookingCount = increment(1);
  }
  await setDoc(ref, data, { merge: true });
}

// ── Suggest 'AT N' default name when admin creates a booking with no customer ──
async function suggestAtName(customers) {
  const re = /^AT\s*(\d+)/i;
  let next = 1;
  for (const c of customers) {
    const m = (c.name || '').match(re);
    if (m) { const n = parseInt(m[1], 10); if (n >= next) next = n + 1; }
  }
  return `AT ${next}`;
}

// ── Customer search (matches BankiBites pattern). Ranks: name prefix > phone prefix > any. ──
function searchCustomers(customers, term) {
  const t = String(term || '').trim().toLowerCase();
  if (!t) return [];
  const out = [];
  for (const c of customers) {
    const name = (c.name || '').toLowerCase();
    const phone = String(c.phone || c.id || '').toLowerCase();
    const addr = (c.address || '').toLowerCase();
    if (name.includes(t) || phone.includes(t) || addr.includes(t)) {
      let rank = 3;
      if (name.startsWith(t)) rank = 0;
      else if (phone.startsWith(t)) rank = 1;
      else if (name.includes(t)) rank = 2;
      out.push({ c, rank });
    }
  }
  out.sort((a, b) => a.rank - b.rank || (a.c.name || '').localeCompare(b.c.name || ''));
  return out.map(x => x.c).slice(0, 8);
}

async function loadAllCustomers(db) {
  try {
    const snap = await getDocs(collection(db, COL.CUSTOMERS));
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  } catch (_) {
    return [];
  }
}

// Cached places for the booking modal — primary source is the shared
// anvisha_meta/places registry (visible to both admin + driver). Falls back
// to scanning trips+bookings the admin has read access to.
// Cached referral names — shared registry at anvisha_meta/referrals with a
// `list` array. Booking form autocomplete pulls from here, and each save
// arrayUnions the entered name back so it appears next time.
let _referralsCache = null;
export async function loadReferrals(db) {
  if (_referralsCache) return _referralsCache;
  const set = new Set();
  const norm = s => String(s || '').trim();
  try {
    const meta = await getDoc(doc(db, COL.META, 'referrals'));
    if (meta.exists()) {
      const list = meta.data().list || [];
      list.forEach(p => { const n = norm(p); if (n) set.add(n); });
    }
  } catch (_) { /* swallow */ }
  // Fall back to scanning bookings so day-one still shows suggestions.
  try {
    const snap = await getDocs(collection(db, COL.BOOKINGS));
    snap.forEach(d => {
      const r = norm((d.data() || {}).referral);
      if (r) set.add(r);
    });
  } catch (_) { /* swallow */ }
  _referralsCache = Array.from(set).sort((a, b) => a.localeCompare(b));
  return _referralsCache;
}
function bustReferralsCache() { _referralsCache = null; }

let _bookingPlacesCache = null;
async function loadAllPlacesForBookingModal(db) {
  if (_bookingPlacesCache) return _bookingPlacesCache;
  const set = new Set();
  const norm = s => String(s || '').trim();
  try {
    const meta = await getDoc(doc(db, COL.META, 'places'));
    if (meta.exists()) {
      const list = meta.data().list || [];
      list.forEach(p => { const n = norm(p); if (n) set.add(n); });
    }
  } catch (_) { /* swallow */ }
  try {
    const snap = await getDocs(collection(db, COL.TRIPS));
    snap.forEach(d => {
      const r = (d.data() || {}).route || {};
      const s = norm(r.source);  if (s) set.add(s);
      const dst = norm(r.destination); if (dst) set.add(dst);
    });
  } catch (_) { /* swallow */ }
  try {
    const snap = await getDocs(collection(db, COL.BOOKINGS));
    snap.forEach(d => {
      const dst = norm((d.data() || {}).destination); if (dst) set.add(dst);
    });
  } catch (_) { /* swallow */ }
  _bookingPlacesCache = Array.from(set).sort((a, b) => a.localeCompare(b));
  return _bookingPlacesCache;
}

async function loadVehiclesRegistry(db) {
  try {
    const meta = await getDoc(doc(db, COL.META, 'vehicles'));
    if (!meta.exists()) return { ids: [], registry: {} };
    const data = meta.data();
    return { ids: Array.isArray(data.ids) ? data.ids : [], registry: data.registry || {} };
  } catch (_) {
    return { ids: [], registry: {} };
  }
}

export async function openBookingModal(db, existing) {
  const isEdit = !!existing;
  const b = existing || {};
  const cust = b.customer || {};
  let customers;
  let vehicleReg;
  window.avBusy(isEdit ? 'Loading booking…' : 'Preparing booking form…');
  try {
    [customers, vehicleReg] = await Promise.all([
      loadAllCustomers(db),
      loadVehiclesRegistry(db),
    ]);
  } finally {
    window.avDone();
  }
  const currentVehicleId = (b.allocatedVehicle && b.allocatedVehicle.id) || '';
  // Show active vehicles + the currently assigned one (even if inactive) so
  // edits don't silently drop a historical assignment.
  const vehicleOptions = vehicleReg.ids
    .map(id => ({ id, ...(vehicleReg.registry[id] || {}) }))
    .filter(v => v.status !== 'inactive' || v.id === currentVehicleId);
  // If the booking's current vehicle has been deleted from the registry, keep it
  // pinned in the dropdown using the booking's snapshot so editing doesn't
  // silently blank it out.
  if (currentVehicleId && !vehicleOptions.some(v => v.id === currentVehicleId)) {
    const snap = b.allocatedVehicle || {};
    vehicleOptions.unshift({
      id: currentVehicleId,
      number: snap.number || currentVehicleId,
      model: snap.model || '',
      status: 'removed',
    });
  }
  // Suggest "AT N" whenever the booking has no customer name yet — covers both
  // admin-created bookings AND web-submitted bookings (which arrive nameless).
  const suggestedName = cust.name ? cust.name : await suggestAtName(customers);
  const html = `
    <form id="bm-form" autocomplete="off" style="text-align:left;">
      <!-- decoys that absorb Chrome autofill so AT N suggestion survives -->
      <input type="text" name="bm-decoy-user" autocomplete="username" style="display:none" tabindex="-1" aria-hidden="true">
      <input type="password" name="bm-decoy-pass" autocomplete="new-password" style="display:none" tabindex="-1" aria-hidden="true">

      <div class="f-row cols-2">
        <div class="f-group">
          <label class="f-label" for="bm-date">Date <span aria-hidden="true">*</span><span class="sr-only"> (required)</span></label>
          <input id="bm-date" type="date" class="f-input" value="${b.date || ''}" autocomplete="off" required>
        </div>
        <div class="f-group">
          <label class="f-label" for="bm-time">Time (HH:MM) <span aria-hidden="true">*</span><span class="sr-only"> (required)</span></label>
          <input id="bm-time" type="time" class="f-input" value="${b.time || ''}" autocomplete="off" required>
        </div>
      </div>
      <div class="f-row cols-2">
        <div class="f-group">
          <label class="f-label" for="bm-pax">Passengers <span aria-hidden="true">*</span><span class="sr-only"> (required)</span></label>
          <input id="bm-pax" type="text" class="f-input" value="${escapeAttr(b.passengers || '')}" placeholder="e.g. 4" autocomplete="off" required>
        </div>
        <div class="f-group">
          <label class="f-label" for="bm-status">Status</label>
          <select id="bm-status" class="f-select">
            ${['new','confirmed','allocated','completed','cancelled'].map(s => `<option value="${s}" ${s === (b.status||'new') ? 'selected' : ''}>${labelFor(s)}</option>`).join('')}
          </select>
        </div>
      </div>
      <div class="f-group mb-12">
        <label class="f-label" for="bm-dest">Destination</label>
        <input id="bm-dest" type="text" class="f-input" value="${escapeAttr(b.destination || '')}" placeholder="e.g. Cuttack Railway Station" autocomplete="off">
      </div>

      <!-- Customer search/pick block -->
      <div class="f-group" style="position:relative;">
        <label class="f-label" for="bm-search">Search existing customer</label>
        <input id="bm-search" type="text" class="f-input" placeholder="Type a name or phone…" autocomplete="off">
        <div id="bm-search-results" class="cust-results" hidden></div>
      </div>
      <div class="flex-row mb-12" style="gap:8px; font-size:12px;">
        <span class="text-muted-an">Not found?</span>
        <button type="button" id="bm-new-cust" class="btn-an btn-an-outline btn-an-sm"><i class="fas fa-user-plus"></i> Use suggested "${escapeHtml(suggestedName)}"</button>
      </div>

      <div class="f-row cols-2">
        <div class="f-group">
          <label class="f-label" for="bm-name">Customer name</label>
          <input id="bm-name" type="text" class="f-input" value="${escapeAttr(suggestedName)}" autocomplete="off">
        </div>
        <div class="f-group">
          <label class="f-label" for="bm-phone">Customer phone</label>
          <input id="bm-phone" type="tel" class="f-input" value="${escapeAttr(cust.phone || '')}" placeholder="10 digits" inputmode="numeric" autocomplete="off">
        </div>
      </div>
      <div class="f-group mb-12">
        <label class="f-label" for="bm-addr">Address (optional)</label>
        <input id="bm-addr" type="text" class="f-input" value="${escapeAttr(cust.address || '')}" autocomplete="off">
      </div>
      <div class="f-row cols-2">
        <div class="f-group">
          <label class="f-label" for="bm-fare">Fare (₹, optional)</label>
          <input id="bm-fare" type="number" class="f-input" value="${b.fare ?? ''}" min="0" step="50" inputmode="numeric" autocomplete="off">
        </div>
        <div class="f-group">
          <label class="f-label" for="bm-paid">Paid?</label>
          <select id="bm-paid" class="f-select">
            <option value="unpaid"  ${_initPay(b) === 'unpaid'  ? 'selected' : ''}>No</option>
            <option value="partial" ${_initPay(b) === 'partial' ? 'selected' : ''}>Partial</option>
            <option value="paid"    ${_initPay(b) === 'paid'    ? 'selected' : ''}>Yes</option>
          </select>
        </div>
      </div>
      <div class="f-row cols-3">
        <div class="f-group">
          <label class="f-label" for="bm-fuel-type">Fuel type <span class="text-muted-an" style="font-weight:400; letter-spacing:0;">— optional</span></label>
          <select id="bm-fuel-type" class="f-select">
            <option value="">—</option>
            ${FUEL_TYPES.map(type => `<option value="${type}"${(b.fuel && b.fuel.type) === type ? ' selected' : ''}>${type}</option>`).join('')}
          </select>
        </div>
        <div class="f-group">
          <label class="f-label" for="bm-fuel-cost">Fuel cost (₹)</label>
          <input id="bm-fuel-cost" type="number" class="f-input" min="0" step="1" inputmode="numeric" value="${b.fuel && b.fuel.cost != null ? escapeAttr(String(b.fuel.cost)) : ''}" placeholder="e.g. 480">
        </div>
        <div class="f-group">
          <label class="f-label" for="bm-fuel-qty">Fuel qty (L / kg)</label>
          <input id="bm-fuel-qty" type="number" class="f-input" min="0" step="0.1" inputmode="decimal" value="${b.fuel && b.fuel.qty != null ? escapeAttr(String(b.fuel.qty)) : ''}" placeholder="e.g. 4.5">
        </div>
      </div>
      <div id="bm-partial-row" class="f-row cols-2" ${_initPay(b) === 'partial' ? '' : 'hidden'}>
        <div class="f-group">
          <label class="f-label" for="bm-collected">Collected amount (₹)</label>
          <input id="bm-collected" type="number" class="f-input" value="${b.collectedAmount != null ? escapeAttr(String(b.collectedAmount)) : ''}" min="0" step="50" inputmode="numeric" autocomplete="off">
        </div>
        <div class="f-group">
          <label class="f-label" for="bm-remaining">Remaining (₹)</label>
          <input id="bm-remaining" type="text" class="f-input" value="" readonly tabindex="-1" aria-readonly="true">
        </div>
      </div>
      <div class="f-group mb-12" style="position:relative;">
        <label class="f-label" for="bm-referral">Referral <span class="text-muted-an" style="font-weight:400; letter-spacing:0;">— optional</span></label>
        <input id="bm-referral" type="text" class="f-input" value="${escapeAttr(b.referral || '')}" placeholder="Who referred this booking?" autocomplete="off">
      </div>
      <div class="f-group mb-12">
        <label class="f-label" for="bm-vehicle">Vehicle <span class="text-muted-an" style="font-weight:400; letter-spacing:0;">— optional</span></label>
        <select id="bm-vehicle" class="f-select">
          <option value="">— Not assigned —</option>
          ${vehicleOptions.map(v => {
            const label = `${v.number || v.id}${v.model ? ' · ' + v.model : ''}${v.status === 'inactive' ? ' · inactive' : ''}`;
            return `<option value="${escapeAttr(v.id)}"${v.id === currentVehicleId ? ' selected' : ''}>${escapeHtml(label)}</option>`;
          }).join('')}
        </select>
        ${vehicleOptions.length === 0 ? `<div class="text-muted-an" style="font-size:12px; margin-top:4px;">Add vehicles in the Vehicles tab to assign one here.</div>` : ''}
      </div>
    </form>
  `;
  const r = await Swal.fire({
    title: isEdit ? 'Edit booking' : 'New booking',
    html,
    width: 640,
    showCancelButton: true,
    confirmButtonText: isEdit ? 'Save changes' : 'Create',
    focusConfirm: false,
    didOpen: () => {
      const searchEl  = document.getElementById('bm-search');
      const resultsEl = document.getElementById('bm-search-results');
      const nameEl    = document.getElementById('bm-name');
      const phoneEl   = document.getElementById('bm-phone');
      const addrEl    = document.getElementById('bm-addr');
      const newBtn    = document.getElementById('bm-new-cust');
      wirePhoneInput(phoneEl);
      // Destination autocomplete from known places.
      const destEl = document.getElementById('bm-dest');
      if (destEl) {
        const dg = destEl.closest('.f-group'); if (dg) dg.style.position = 'relative';
        // Pull places from trips + bookings; same loader as trips.js but
        // duplicated to avoid a cross-module dep cycle.
        loadAllPlacesForBookingModal(db).then(places => wirePlaceAutocomplete(destEl, places));
      }
      // Referral autocomplete — reuses the places-style dropdown wiring.
      const refEl = document.getElementById('bm-referral');
      if (refEl) {
        loadReferrals(db).then(names => wirePlaceAutocomplete(refEl, names));
      }

      function applyCustomer(c) {
        nameEl.value  = c.name    || '';
        phoneEl.value = c.phone   || c.id || '';
        addrEl.value  = c.address || '';
        resultsEl.hidden = true;
        resultsEl.innerHTML = '';
        searchEl.value = '';
      }

      searchEl && searchEl.addEventListener('input', () => {
        const matches = searchCustomers(customers, searchEl.value);
        if (!matches.length) {
          resultsEl.hidden = true;
          resultsEl.innerHTML = '';
          return;
        }
        resultsEl.innerHTML = matches.map(c => `
          <button type="button" class="cust-result" data-phone="${escapeAttr(c.phone || c.id)}">
            <strong>${escapeHtml(c.name || '—')}</strong>
            <span class="text-muted-an">· +91 ${escapeHtml(c.phone || c.id)}</span>
            ${c.address ? `<div class="text-muted-an" style="font-size:11px;">${escapeHtml(c.address.slice(0, 60))}</div>` : ''}
          </button>
        `).join('');
        resultsEl.hidden = false;
      });

      resultsEl && resultsEl.addEventListener('click', e => {
        const btn = e.target.closest('.cust-result');
        if (!btn) return;
        const phone = btn.dataset.phone;
        const c = customers.find(x => (x.phone || x.id) === phone);
        if (c) applyCustomer(c);
      });

      // Partial-payment row: toggle visibility + live-compute remaining.
      const payEl       = document.getElementById('bm-paid');
      const partialRow  = document.getElementById('bm-partial-row');
      const fareEl      = document.getElementById('bm-fare');
      const collectedEl = document.getElementById('bm-collected');
      const remainingEl = document.getElementById('bm-remaining');
      function syncPartial() {
        const isPartial = payEl.value === 'partial';
        if (isPartial) partialRow.removeAttribute('hidden');
        else partialRow.setAttribute('hidden', '');
        const fare = Number(fareEl.value || 0);
        const col  = Number(collectedEl.value || 0);
        const rem  = Math.max(0, fare - col);
        remainingEl.value = isFinite(rem) ? `₹${rem}` : '';
      }
      payEl.addEventListener('change', syncPartial);
      fareEl.addEventListener('input', syncPartial);
      collectedEl.addEventListener('input', syncPartial);
      syncPartial();

      // "Use suggested AT N" — restores the suggestion if user wiped it.
      newBtn && newBtn.addEventListener('click', () => {
        nameEl.value  = suggestedName;
        phoneEl.value = '';
        addrEl.value  = '';
        searchEl.value = '';
        resultsEl.hidden = true;
      });
    },
    preConfirm: () => {
      const date = document.getElementById('bm-date').value;
      const time = document.getElementById('bm-time').value;
      const pax  = document.getElementById('bm-pax').value.trim();
      if (!date || !time || !pax) {
        Swal.showValidationMessage('Date, time and passengers are required');
        return false;
      }
      const fareRaw = document.getElementById('bm-fare').value;
      const fare    = fareRaw === '' ? null : Number(fareRaw);
      const paymentStatus = document.getElementById('bm-paid').value; // 'paid' | 'partial' | 'unpaid'
      const paid    = paymentStatus === 'paid';
      // Paid bookings must have a fare — otherwise the P&L / payments KPIs
      // record a "paid" doc with no amount, which silently corrupts revenue.
      if (paid && (!Number.isFinite(fare) || fare <= 0)) {
        Swal.showValidationMessage('Set a fare amount before marking the booking as paid.');
        return false;
      }
      let collectedAmount = null;
      if (paymentStatus === 'partial') {
        if (!Number.isFinite(fare) || fare <= 0) {
          Swal.showValidationMessage('Set a fare amount before marking the booking as partial.');
          return false;
        }
        const colRaw = document.getElementById('bm-collected').value;
        const col    = colRaw === '' ? NaN : Number(colRaw);
        if (!Number.isFinite(col) || col <= 0) {
          Swal.showValidationMessage('Enter the collected amount (greater than 0) for a partial payment.');
          return false;
        }
        if (col >= fare) {
          Swal.showValidationMessage('Collected amount must be less than fare. Use "Yes" if fully paid.');
          return false;
        }
        collectedAmount = col;
      }
      const phoneRaw = document.getElementById('bm-phone').value.trim();
      const phone    = phoneRaw ? normalisePhone(phoneRaw) : '';
      const referral = document.getElementById('bm-referral').value.trim() || null;
      const fuelCostRaw = document.getElementById('bm-fuel-cost').value;
      const fuelQtyRaw = document.getElementById('bm-fuel-qty').value;
      const fuelCost = fuelCostRaw === '' ? null : Number(fuelCostRaw);
      const fuelQty = fuelQtyRaw === '' ? null : Number(fuelQtyRaw);
      if ((fuelCost != null && (!Number.isFinite(fuelCost) || fuelCost < 0)) || (fuelQty != null && (!Number.isFinite(fuelQty) || fuelQty < 0))) {
        Swal.showValidationMessage('Fuel cost and quantity must be valid non-negative numbers.');
        return false;
      }
      const fuelType = document.getElementById('bm-fuel-type').value;
      const fuel = (fuelType || fuelCost != null || fuelQty != null)
        ? { type: fuelType || null, qty: fuelQty, cost: fuelCost }
        : null;
      const vehicleId = document.getElementById('bm-vehicle').value;
      let allocatedVehicle = null;
      if (vehicleId) {
        const vr = vehicleReg.registry[vehicleId];
        if (vr) {
          allocatedVehicle = {
            id: vehicleId,
            number: vr.number || null,
            type: vr.type || null,
            model: vr.model || null,
            capacity: vr.capacity != null ? vr.capacity : null,
          };
        } else if (vehicleId === currentVehicleId && b.allocatedVehicle) {
          // Vehicle deleted from registry — preserve the booking's snapshot.
          allocatedVehicle = b.allocatedVehicle;
        }
      }
      return {
        date, time, passengers: pax,
        destination: document.getElementById('bm-dest').value.trim() || null,
        status: document.getElementById('bm-status').value,
        customer: {
          name:    document.getElementById('bm-name').value.trim() || null,
          phone:   phone || null,
          address: document.getElementById('bm-addr').value.trim() || null,
        },
        fare,
        paid,
        paymentStatus,
        collectedAmount,
        referral,
        fuel,
        allocatedVehicle,
      };
    },
  });
  if (!r.isConfirmed) return null;
  window.avBusy('Saving…');
  try {
    let savedId;
    if (isEdit) {
      await updateDoc(doc(db, COL.BOOKINGS, existing.id), { ...r.value, updatedAt: serverTimestamp() });
      savedId = existing.id;
    } else {
      const ref = await addDoc(collection(db, COL.BOOKINGS), {
        ...r.value, source: 'admin', createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
      });
      savedId = ref.id;
    }
    // Auto-upsert customer
    try { await upsertCustomerFromBooking(db, r.value.customer, savedId); } catch (_) { /* non-blocking */ }
    // Register the referral so it appears in autocomplete next time.
    if (r.value.referral) {
      try {
        await setDoc(doc(db, COL.META, 'referrals'), {
          list: arrayUnion(String(r.value.referral).trim()),
          updatedAt: serverTimestamp(),
        }, { merge: true });
        bustReferralsCache();
      } catch (_) { /* swallow */ }
    }
    // Register the destination so it appears in everyone's autocomplete.
    if (r.value.destination) {
      try {
        await setDoc(doc(db, COL.META, 'places'), {
          list: arrayUnion(String(r.value.destination).trim()),
          updatedAt: serverTimestamp(),
        }, { merge: true });
        _bookingPlacesCache = null;
      } catch (_) { /* swallow */ }
    }
    window.avDone();
    return { id: savedId, ...r.value };
  } catch (e) {
    window.avDone();
    Swal.fire('Save failed', e.message || String(e), 'error');
    return null;
  }
}

function escapeHtml(s) {
  if (s == null) return '';
  return String(s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}
function escapeAttr(s) { return escapeHtml(s); }
