import { COL } from '../firebase-config.js';
import {
  doc, getDoc, setDoc, onSnapshot, serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/9.20.0/firebase-firestore.js';
import { fmtNum, fmtDate } from './analytics.js';

// Vehicle registry lives at META/vehicles as:
//   { ids: [...], registry: { id: { number, type, model, capacity, status, ... } } }
// Mirrors META/drivers shape. Bookings and expenses snapshot vehicle details so
// editing a vehicle here does not retroactively rewrite history.

const VEHICLE_TYPES = ['SUV', 'Sedan', 'MUV', 'Hatchback', 'Other'];
const EXPIRY_WARN_DAYS = 30;

export async function renderVehicles(ctx) {
  const { panel, db } = ctx;
  panel.innerHTML = `
    <div class="card-an ex-card">
      <button id="vh-toggle" type="button" class="ex-toggle" aria-expanded="false" aria-controls="vh-form">
        <span class="ex-toggle__label"><i class="fas fa-plus"></i> Add / edit vehicle</span>
        <i class="fas fa-chevron-down ex-toggle__chevron" aria-hidden="true"></i>
      </button>
      <div id="vh-form" class="ex-form-wrap" hidden>
        <p class="card-sub mb-12">
          Add each vehicle Anvisha operates. Active vehicles show up in the
          booking + expense dropdowns. Insurance / PUC within ${EXPIRY_WARN_DAYS} days flags a
          warning.
        </p>
        <input type="hidden" id="vh-id" value="">
        <div class="f-row cols-3">
          <div class="f-group"><label class="f-label" for="vh-number">Vehicle number</label><input id="vh-number" type="text" class="f-input" placeholder="OD 02 DQ 7999"></div>
          <div class="f-group">
            <label class="f-label" for="vh-type">Type</label>
            <select id="vh-type" class="f-select">
              ${VEHICLE_TYPES.map(t => `<option value="${t}">${t}</option>`).join('')}
            </select>
          </div>
          <div class="f-group"><label class="f-label" for="vh-model">Model</label><input id="vh-model" type="text" class="f-input" placeholder="e.g. Toyota Innova Crysta"></div>
        </div>
        <div class="f-row cols-3">
          <div class="f-group"><label class="f-label" for="vh-capacity">Seating capacity</label><input id="vh-capacity" type="number" class="f-input" min="1" step="1" inputmode="numeric" placeholder="e.g. 7"></div>
          <div class="f-group">
            <label class="f-label" for="vh-status">Status</label>
            <select id="vh-status" class="f-select">
              <option value="active">Active</option>
              <option value="inactive">Inactive</option>
            </select>
          </div>
          <div class="f-group"><label class="f-label" for="vh-reg-date">Registration date</label><input id="vh-reg-date" type="date" class="f-input"></div>
        </div>
        <div class="f-row cols-3">
          <div class="f-group"><label class="f-label" for="vh-rc">RC number</label><input id="vh-rc" type="text" class="f-input"></div>
          <div class="f-group"><label class="f-label" for="vh-ins">Insurance expiry</label><input id="vh-ins" type="date" class="f-input"></div>
          <div class="f-group"><label class="f-label" for="vh-puc">PUC expiry</label><input id="vh-puc" type="date" class="f-input"></div>
        </div>
        <div class="flex-row mt-8" style="gap:8px;">
          <button id="vh-save" class="btn-an"><i class="fas fa-check"></i> <span id="vh-save-label">Save vehicle</span></button>
          <button id="vh-cancel-edit" type="button" class="btn-an btn-an-outline" hidden><i class="fas fa-xmark"></i> Cancel edit</button>
        </div>
      </div>
    </div>

    <div id="vh-list" class="row-list mt-12"></div>
  `;

  const toggleBtn = panel.querySelector('#vh-toggle');
  const formWrap  = panel.querySelector('#vh-form');
  function openForm() {
    formWrap.hidden = false;
    toggleBtn.setAttribute('aria-expanded', 'true');
    toggleBtn.classList.add('is-open');
  }
  function closeForm() {
    formWrap.hidden = true;
    toggleBtn.setAttribute('aria-expanded', 'false');
    toggleBtn.classList.remove('is-open');
  }
  toggleBtn.addEventListener('click', () => (formWrap.hidden ? openForm() : closeForm()));

  const idEl       = panel.querySelector('#vh-id');
  const numberEl   = panel.querySelector('#vh-number');
  const typeEl     = panel.querySelector('#vh-type');
  const modelEl    = panel.querySelector('#vh-model');
  const capEl      = panel.querySelector('#vh-capacity');
  const statusEl   = panel.querySelector('#vh-status');
  const regDateEl  = panel.querySelector('#vh-reg-date');
  const rcEl       = panel.querySelector('#vh-rc');
  const insEl      = panel.querySelector('#vh-ins');
  const pucEl      = panel.querySelector('#vh-puc');
  const saveLabel  = panel.querySelector('#vh-save-label');
  const cancelBtn  = panel.querySelector('#vh-cancel-edit');
  const list       = panel.querySelector('#vh-list');

  let meta = null;

  function resetForm() {
    idEl.value = '';
    numberEl.value = '';
    typeEl.value = VEHICLE_TYPES[0];
    modelEl.value = '';
    capEl.value = '';
    statusEl.value = 'active';
    regDateEl.value = '';
    rcEl.value = '';
    insEl.value = '';
    pucEl.value = '';
    saveLabel.textContent = 'Save vehicle';
    cancelBtn.hidden = true;
  }

  function loadIntoForm(id) {
    const v = (meta && meta.registry && meta.registry[id]) || null;
    if (!v) return;
    idEl.value = id;
    numberEl.value = v.number || '';
    typeEl.value = VEHICLE_TYPES.includes(v.type) ? v.type : VEHICLE_TYPES[0];
    modelEl.value = v.model || '';
    capEl.value = v.capacity != null ? String(v.capacity) : '';
    statusEl.value = v.status === 'inactive' ? 'inactive' : 'active';
    regDateEl.value = v.registrationDate || '';
    rcEl.value = v.rcNumber || '';
    insEl.value = v.insuranceExpiry || '';
    pucEl.value = v.pucExpiry || '';
    saveLabel.textContent = 'Update vehicle';
    cancelBtn.hidden = false;
    openForm();
  }

  cancelBtn.addEventListener('click', () => resetForm());

  onSnapshot(doc(db, COL.META, 'vehicles'), snap => {
    meta = snap.exists() ? snap.data() : { ids: [], registry: {} };
    render();
  });

  panel.querySelector('#vh-save').addEventListener('click', async () => {
    const number   = numberEl.value.trim();
    const type     = typeEl.value;
    const model    = modelEl.value.trim();
    const capacity = parseInt(capEl.value, 10);
    const status   = statusEl.value;
    if (!number || !model || !Number.isFinite(capacity) || capacity <= 0) {
      Swal.fire('Missing fields', 'Vehicle number, model and a positive capacity are required.', 'warning');
      return;
    }
    try {
      window.avBusy('Saving vehicle…');
      const ref = doc(db, COL.META, 'vehicles');
      const cur = await getDoc(ref);
      const data = cur.exists() ? cur.data() : { ids: [], registry: {} };
      const ids = Array.isArray(data.ids) ? data.ids.slice() : [];
      const registry = (data.registry && typeof data.registry === 'object') ? { ...data.registry } : {};

      let id = idEl.value.trim();
      const isNew = !id;
      if (isNew) id = `veh-${Date.now()}`;
      if (!ids.includes(id)) ids.push(id);

      const prev = registry[id] || {};
      registry[id] = {
        number,
        type,
        model,
        capacity,
        status,
        registrationDate: regDateEl.value || null,
        rcNumber: rcEl.value.trim() || null,
        insuranceExpiry: insEl.value || null,
        pucExpiry: pucEl.value || null,
        createdAt: prev.createdAt || serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      await setDoc(ref, { ids, registry, updatedAt: serverTimestamp() }, { merge: true });
      window.avDone();
      resetForm();
      Swal.fire({ icon: 'success', title: isNew ? 'Vehicle added' : 'Vehicle updated', timer: 1100, showConfirmButton: false });
    } catch (e) {
      window.avDone();
      Swal.fire('Save failed', e.message || String(e), 'error');
    }
  });

  function render() {
    if (!meta || !meta.ids || !meta.ids.length) {
      list.innerHTML = `<div class="empty"><i class="fas fa-car-side"></i> No vehicles added yet.</div>`;
      return;
    }
    list.innerHTML = meta.ids.map(id => {
      const v = (meta.registry && meta.registry[id]) || {};
      const isInactive = v.status === 'inactive';
      const insWarn = expiryChip(v.insuranceExpiry, 'Insurance');
      const pucWarn = expiryChip(v.pucExpiry, 'PUC');
      return `
      <div class="row-card">
        <div class="row-top">
          <div class="flex-row flex-grow">
            <strong>${escapeHtml(v.number || id.slice(0, 10))}</strong>
            <span class="text-muted-an">${escapeHtml(v.type || '—')}${v.capacity ? ' · ' + fmtNum(v.capacity) + ' seats' : ''}</span>
          </div>
          <div class="flex-row" style="gap:6px;">
            <span class="chip ${isInactive ? 'cancelled' : 'completed'}">${isInactive ? 'Inactive' : 'Active'}</span>
            ${insWarn}
            ${pucWarn}
          </div>
        </div>
        <div class="row-meta">
          <div><b>Model</b> ${escapeHtml(v.model || '—')}</div>
          ${v.rcNumber      ? `<div><b>RC</b> ${escapeHtml(v.rcNumber)}</div>` : ''}
          ${v.registrationDate ? `<div><b>Registered</b> ${escapeHtml(fmtDate(v.registrationDate))}</div>` : ''}
          ${v.insuranceExpiry  ? `<div><b>Insurance exp</b> ${escapeHtml(fmtDate(v.insuranceExpiry))}</div>` : ''}
          ${v.pucExpiry        ? `<div><b>PUC exp</b> ${escapeHtml(fmtDate(v.pucExpiry))}</div>` : ''}
        </div>
        <div class="row-actions">
          <button class="btn-an btn-an-outline btn-an-sm" data-action="edit" data-id="${escapeAttr(id)}"><i class="fas fa-pen"></i> Edit</button>
          <button class="btn-an btn-an-outline btn-an-sm" data-action="remove" data-id="${escapeAttr(id)}" style="margin-left:auto;"><i class="fas fa-trash"></i> Delete</button>
        </div>
      </div>
      `;
    }).join('');
    list.querySelectorAll('[data-action="edit"]').forEach(el => {
      el.addEventListener('click', () => loadIntoForm(el.dataset.id));
    });
    list.querySelectorAll('[data-action="remove"]').forEach(el => {
      el.addEventListener('click', () => removeVehicle(db, el.dataset.id));
    });
  }
}

function expiryChip(dateStr, label) {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return '';
  const now = new Date();
  const ms = d.getTime() - now.getTime();
  const days = Math.ceil(ms / 86400000);
  if (days < 0) {
    return `<span class="chip cancelled" title="${label} expired"><i class="fas fa-triangle-exclamation"></i> ${label} expired</span>`;
  }
  if (days <= 30) {
    return `<span class="chip partial" title="${label} expires in ${days} day${days === 1 ? '' : 's'}"><i class="fas fa-clock"></i> ${label} in ${days}d</span>`;
  }
  return '';
}

async function removeVehicle(db, id) {
  const r = await Swal.fire({
    title: 'Delete vehicle?',
    text: 'Past bookings and expenses that reference this vehicle keep their snapshot details.',
    icon: 'warning', showCancelButton: true, confirmButtonText: 'Delete', confirmButtonColor: '#ef4444',
  });
  if (!r.isConfirmed) return;
  try {
    window.avBusy('Deleting…');
    const ref = doc(db, COL.META, 'vehicles');
    const cur = await getDoc(ref);
    if (!cur.exists()) { window.avDone(); return; }
    const data = cur.data();
    const ids = (data.ids || []).filter(x => x !== id);
    const registry = { ...(data.registry || {}) };
    delete registry[id];
    await setDoc(ref, { ids, registry, updatedAt: serverTimestamp() }, { merge: true });
    window.avDone();
  } catch (e) {
    window.avDone();
    Swal.fire('Failed', e.message || String(e), 'error');
  }
}

function escapeHtml(s) {
  if (s == null) return '';
  return String(s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}
function escapeAttr(s) { return escapeHtml(s); }
