'use strict';

const authView = document.querySelector('#auth-view');
const dashboardView = document.querySelector('#dashboard-view');
const adminView = document.querySelector('#admin-view');
const veterinarianView = document.querySelector('#veterinarian-view');
const loginForm = document.querySelector('#login-form');
const registerForm = document.querySelector('#register-form');
const registerRole = document.querySelector('#register-role');
const vetDocumentField = document.querySelector('#vet-document-field');
const vetDocumentInput = document.querySelector('#vet-document');
const authMessage = document.querySelector('#auth-message');
const requestForm = document.querySelector('#request-form');
const requestMessage = document.querySelector('#form-message');
const networkStatus = document.querySelector('#network-status');
const requestNavCount = document.querySelector('#request-nav-count');
const mobileMenu = document.querySelector('#mobile-menu');
const sidebar = document.querySelector('#sidebar');
const sidebarScrim = document.querySelector('#sidebar-scrim');
const OFFLINE_USER_KEY = 'connect-offline-user-v1';
let currentUser = null;
let requestCache = [];

function queueKey() {
  return `connect-offline-queue-v2:${currentUser.id}`;
}

function requestsCacheKey(userId) {
  return `connect-offline-requests-v1:${userId}`;
}

function queueRead() {
  try {
    const value = JSON.parse(localStorage.getItem(queueKey()) || '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function queueWrite(queue) {
  localStorage.setItem(queueKey(), JSON.stringify(queue));
  networkStatus.textContent = navigator.onLine
    ? `Online${queue.length ? ` · ${queue.length} queued` : ''}`
    : `Offline${queue.length ? ` · ${queue.length} saved` : ''}`;
  document.querySelector('.connection-pill').classList.toggle('is-offline', !navigator.onLine);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: 'same-origin',
    ...options,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...options.headers,
    },
  });
  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error('The server returned an unreadable response. Please try again.');
  }
  if (response.status === 401
    && (['/api/me/requests', '/api/requests', '/api/sync'].includes(path) || path.startsWith('/api/admin/'))) {
    showAuth();
    authMessage.textContent = 'Your session has expired. Please sign in again.';
  }
  if (!response.ok) throw new Error(body.error || 'The request could not be completed.');
  return body;
}

function switchAuthMode(mode) {
  const signingIn = mode === 'login';
  document.querySelector('#login-tab').classList.toggle('is-active', signingIn);
  document.querySelector('#login-tab').setAttribute('aria-selected', String(signingIn));
  document.querySelector('#register-tab').classList.toggle('is-active', !signingIn);
  document.querySelector('#register-tab').setAttribute('aria-selected', String(!signingIn));
  loginForm.hidden = !signingIn;
  registerForm.hidden = signingIn;
  document.querySelector('#auth-title').textContent = signingIn ? 'Good to see you again' : 'Start with Connect';
  document.querySelector('#auth-subtitle').textContent = signingIn
    ? 'Sign in to access your Farmer & Vet Connect workspace.'
    : 'Create a farmer account or apply for veterinarian access.';
  authMessage.textContent = '';
}

function updateRegistrationRole() {
  const isVeterinarian = registerRole.value === 'veterinarian';
  vetDocumentField.hidden = !isVeterinarian;
  vetDocumentInput.required = isVeterinarian;
  registerForm.querySelector('button[type="submit"] span:first-child').textContent =
    isVeterinarian ? 'Submit for approval' : 'Create my account';
}

function setUserDetails(user) {
  const firstName = user.fullName.trim().split(/\s+/)[0];
  const initials = user.fullName.trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase();
  document.querySelector('#sidebar-name').textContent = user.fullName;
  document.querySelector('#sidebar-avatar').textContent = initials;
  document.querySelector('#topbar-avatar').textContent = initials;
  document.querySelector('#topbar-name').textContent = user.fullName;
  document.querySelector('#topbar-district').textContent = user.district;
  document.querySelector('#welcome-heading').textContent = `Welcome back, ${firstName}`;
  document.querySelector('#account-avatar').textContent = initials;
  document.querySelector('#account-name').textContent = user.fullName;
  document.querySelector('#account-email').textContent = user.email;
  document.querySelector('#account-phone').textContent = user.phone;
  document.querySelector('#account-district').textContent = user.district;
}

function openDashboard(user) {
  currentUser = user;
  authView.hidden = true;
  dashboardView.hidden = true;
  adminView.hidden = true;
  veterinarianView.hidden = true;
  if (user.role === 'admin') {
    sessionStorage.removeItem(OFFLINE_USER_KEY);
    requestCache = [];
    document.querySelector('#admin-name').textContent = user.fullName;
    adminView.hidden = false;
    loadVetApplications();
    return;
  }
  if (user.role === 'veterinarian') {
    sessionStorage.removeItem(OFFLINE_USER_KEY);
    requestCache = [];
    document.querySelector('#veterinarian-welcome').textContent = `Welcome, ${user.fullName}`;
    document.querySelector('#veterinarian-email').textContent = user.email;
    document.querySelector('#veterinarian-phone').textContent = user.phone;
    document.querySelector('#veterinarian-district').textContent = user.district;
    veterinarianView.hidden = false;
    return;
  }
  sessionStorage.setItem(OFFLINE_USER_KEY, JSON.stringify(user));
  try {
    const cached = JSON.parse(sessionStorage.getItem(requestsCacheKey(user.id)) || '[]');
    requestCache = Array.isArray(cached) ? cached : [];
  } catch {
    requestCache = [];
  }
  setUserDetails(user);
  dashboardView.hidden = false;
  setSection('dashboard');
  queueWrite(queueRead());
  loadDashboard().catch((error) => {
    const notice = document.querySelector('#dashboard-message');
    notice.textContent = navigator.onLine
      ? `Your dashboard could not be refreshed: ${error.message}`
      : 'You are offline. Showing the last synced requests; new care requests will sync when your connection returns.';
    notice.hidden = false;
  });
  syncQueue();
}

function showAuth() {
  sessionStorage.removeItem(OFFLINE_USER_KEY);
  currentUser = null;
  requestCache = [];
  dashboardView.hidden = true;
  adminView.hidden = true;
  veterinarianView.hidden = true;
  authView.hidden = false;
  switchAuthMode('login');
}

function setSection(section) {
  const labels = {
    dashboard: 'Overview',
    'new-request': 'New care request',
    requests: 'My requests',
    vets: 'Vet network',
    account: 'Account settings',
  };
  if (!labels[section]) return;
  for (const page of document.querySelectorAll('[data-page]')) {
    const active = page.dataset.page === section;
    page.hidden = !active;
    page.classList.toggle('is-visible', active);
  }
  for (const item of document.querySelectorAll('.nav-item[data-section]')) {
    item.classList.toggle('is-active', item.dataset.section === section);
  }
  document.querySelector('#breadcrumb-current').textContent = labels[section];
  sidebar.classList.remove('is-open');
  sidebarScrim.hidden = true;
  mobileMenu.setAttribute('aria-expanded', 'false');
  if (section === 'requests' || section === 'dashboard') renderRequests();
  if (section === 'vets') loadVets();
}

function formatDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Date unavailable';
  return new Intl.DateTimeFormat('en-RW', { dateStyle: 'medium' }).format(date);
}

function statusLabel(status) {
  return ({
    assigned: 'Awaiting care',
    in_progress: 'In progress',
    resolved: 'Resolved',
    cancelled: 'Cancelled',
  })[status] || status.replaceAll('_', ' ');
}

function makeRequestCard(request) {
  const card = document.createElement('article');
  card.className = 'request-row';
  const animal = document.createElement('div');
  animal.className = 'request-animal-icon';
  animal.textContent = request.animalType === 'Cow' ? '◉' : '✦';
  const details = document.createElement('div');
  details.className = 'request-row-details';
  const title = document.createElement('strong');
  title.textContent = `${request.animalType} · ${request.district}`;
  const description = document.createElement('span');
  description.textContent = request.symptoms;
  const vet = document.createElement('small');
  vet.textContent = `Veterinarian: ${request.assignedVetName || 'being assigned'} · ${formatDate(request.receivedAt)}`;
  details.append(title, description, vet);
  const meta = document.createElement('div');
  meta.className = 'request-row-meta';
  const status = document.createElement('span');
  status.className = `status-badge status-${request.status}`;
  status.textContent = statusLabel(request.status);
  const urgency = document.createElement('small');
  urgency.className = `urgency-label urgency-${request.urgency}`;
  urgency.textContent = `${request.urgency} priority`;
  meta.append(status, urgency);
  card.append(animal, details, meta);
  if (request.vetAdvice) {
    const advice = document.createElement('p');
    advice.className = 'vet-advice';
    advice.textContent = `Vet update: ${request.vetAdvice}`;
    card.append(advice);
  }
  return card;
}

function renderRequests() {
  const query = document.querySelector('#dashboard-search').value.trim().toLowerCase();
  const filtered = requestCache.filter((request) => [
    request.animalType,
    request.district,
    request.status,
    request.symptoms,
    request.assignedVetName,
  ].some((value) => String(value || '').toLowerCase().includes(query)));

  const recent = document.querySelector('#recent-list');
  const all = document.querySelector('#all-requests-list');
  recent.replaceChildren();
  all.replaceChildren();
  document.querySelector('#all-request-count').textContent = `${filtered.length} ${filtered.length === 1 ? 'record' : 'records'}`;
  requestNavCount.textContent = String(requestCache.length);

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const icon = document.createElement('span');
    icon.className = 'empty-icon';
    icon.textContent = query ? '⌕' : '♡';
    const title = document.createElement('strong');
    title.textContent = query ? 'No matching requests' : 'Your care journey starts here';
    const description = document.createElement('span');
    description.textContent = query
      ? 'Try another search term or clear your search.'
      : 'Submit a request and your latest updates will appear here.';
    empty.append(icon, title, description);
    if (!query) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button button-secondary';
      button.dataset.section = 'new-request';
      button.textContent = 'Request veterinary care';
      empty.append(button);
    }
    recent.append(empty.cloneNode(true));
    all.append(empty);
  } else {
    for (const request of filtered.slice(0, 4)) recent.append(makeRequestCard(request));
    for (const request of filtered) all.append(makeRequestCard(request));
  }

  const count = requestCache.length;
  const open = requestCache.filter((request) => request.status === 'assigned').length;
  const inProgress = requestCache.filter((request) => request.status === 'in_progress').length;
  const resolved = requestCache.filter((request) => request.status === 'resolved').length;
  document.querySelector('#stat-total').textContent = String(count);
  document.querySelector('#stat-open').textContent = String(open);
  document.querySelector('#stat-progress').textContent = String(inProgress);
  document.querySelector('#stat-resolved').textContent = String(resolved);
}

async function loadDashboard() {
  const body = await api('/api/me/requests');
  requestCache = body.requests;
  sessionStorage.setItem(requestsCacheKey(currentUser.id), JSON.stringify(requestCache));
  const notice = document.querySelector('#dashboard-message');
  notice.hidden = true;
  notice.textContent = '';
  renderRequests();
}

async function loadVets() {
  const list = document.querySelector('#vet-list');
  list.replaceChildren();
  const loading = document.createElement('p');
  loading.className = 'inline-status';
  loading.textContent = 'Loading veterinarians…';
  list.append(loading);
  try {
    const body = await api(`/api/vets?district=${encodeURIComponent(currentUser.district)}`);
    list.replaceChildren();
    if (body.vets.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'inline-status';
      empty.textContent = 'No active veterinarians are listed in this district yet.';
      list.append(empty);
      return;
    }
    for (const vet of body.vets) {
      const card = document.createElement('article');
      card.className = 'vet-card';
      const icon = document.createElement('span');
      icon.className = 'vet-avatar';
      icon.textContent = vet.name.split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase();
      const name = document.createElement('h3');
      name.textContent = vet.name;
      const district = document.createElement('p');
      district.textContent = vet.district;
      const phone = document.createElement('a');
      phone.href = `tel:${vet.phone}`;
      phone.textContent = vet.phone;
      card.append(icon, name, district, phone);
      list.append(card);
    }
  } catch (error) {
    list.replaceChildren();
    const failure = document.createElement('p');
    failure.className = 'inline-status';
    failure.textContent = `Veterinarians could not be loaded: ${error.message}`;
    list.append(failure);
  }
}

async function loadVetApplications() {
  const list = document.querySelector('#vet-applications-list');
  const message = document.querySelector('#admin-message');
  list.replaceChildren();
  try {
    const body = await api('/api/admin/vet-applications');
    if (body.applications.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'inline-status';
      empty.textContent = 'There are no veterinarian applications awaiting review.';
      list.append(empty);
      return;
    }
    for (const application of body.applications) {
      const card = document.createElement('article');
      card.className = 'review-card';
      const details = document.createElement('div');
      const name = document.createElement('h2');
      name.textContent = application.fullName;
      const contact = document.createElement('p');
      contact.textContent = `${application.email} · ${application.phone} · ${application.district}`;
      const submitted = document.createElement('p');
      submitted.textContent = `Submitted ${formatDate(application.submittedAt)}`;
      const documentLink = document.createElement('a');
      documentLink.className = 'vet-document-link';
      documentLink.href = `/api/admin/vet-applications/${encodeURIComponent(application.id)}/document`;
      documentLink.textContent = 'Download supporting document';
      details.append(name, contact, submitted, documentLink);

      const actions = document.createElement('div');
      actions.className = 'review-actions';
      for (const status of ['approved', 'rejected']) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = status === 'approved' ? 'button button-primary' : 'button button-danger';
        button.dataset.reviewUser = application.id;
        button.dataset.reviewStatus = status;
        button.textContent = status === 'approved' ? 'Approve' : 'Reject';
        actions.append(button);
      }
      card.append(details, actions);
      list.append(card);
    }
  } catch (error) {
    message.textContent = `Applications could not be loaded: ${error.message}`;
  }
}

function makeRequest(formData) {
  return {
    clientId: crypto.randomUUID(),
    farmerName: currentUser.fullName,
    phone: currentUser.phone,
    district: currentUser.district,
    animalType: formData.get('animalType'),
    urgency: formData.get('urgency'),
    symptoms: formData.get('symptoms').trim(),
  };
}

async function submitRequest(request) {
  return api('/api/sync', {
    method: 'POST',
    body: JSON.stringify({ requests: [request] }),
  });
}

async function syncQueue() {
  if (!currentUser || !navigator.onLine) return;
  const queue = queueRead();
  if (queue.length === 0) {
    queueWrite(queue);
    return;
  }
  try {
    const result = await api('/api/sync', {
      method: 'POST',
      body: JSON.stringify({ requests: queue }),
    });
    queueWrite([]);
    requestMessage.textContent = `Synced ${result.synced} saved request(s); ${result.duplicates} were already received.`;
    await loadDashboard();
  } catch (error) {
    requestMessage.textContent = `Saved requests will retry when you are online: ${error.message}`;
  }
}

document.querySelector('#login-tab').addEventListener('click', () => switchAuthMode('login'));
document.querySelector('#register-tab').addEventListener('click', () => switchAuthMode('register'));
registerRole.addEventListener('change', updateRegistrationRole);
updateRegistrationRole();

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = new FormData(loginForm);
  const submit = loginForm.querySelector('button[type="submit"]');
  submit.disabled = true;
  authMessage.textContent = 'Signing in…';
  try {
    const result = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email: data.get('email'),
        password: data.get('password'),
        rememberMe: data.get('rememberMe') === 'on',
      }),
    });
    loginForm.reset();
    openDashboard(result.user);
  } catch (error) {
    authMessage.textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});

registerForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = new FormData(registerForm);
  const submit = registerForm.querySelector('button[type="submit"]');
  submit.disabled = true;
  authMessage.textContent = 'Creating your account…';
  try {
    const role = data.get('role');
    let documentData;
    if (role === 'veterinarian') {
      const file = vetDocumentInput.files[0];
      if (!file) throw new Error('Choose a supporting qualification document');
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
      }
      documentData = btoa(binary);
    }
    const result = await api('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        fullName: data.get('fullName'),
        email: data.get('email'),
        phone: data.get('phone'),
        district: data.get('district'),
        password: data.get('password'),
        role,
        ...(role === 'veterinarian' ? {
          documentMime: vetDocumentInput.files[0].type,
          documentData,
        } : {}),
      }),
    });
    registerForm.reset();
    updateRegistrationRole();
    if (result.pendingReview) {
      switchAuthMode('login');
      authMessage.textContent = result.message;
      return;
    }
    openDashboard(result.user);
  } catch (error) {
    authMessage.textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});

requestForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const request = makeRequest(new FormData(requestForm));
  const submit = requestForm.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    if (!navigator.onLine) throw new Error('offline');
    const result = await submitRequest(request);
    requestMessage.textContent = result.duplicates
      ? `This request was already received and assigned to ${result.requests[0].assignedVetName}.`
      : `Request sent and assigned to ${result.requests[0].assignedVetName}.`;
    requestForm.reset();
    await loadDashboard();
  } catch (error) {
    if (error.message === 'offline') {
      const queue = queueRead();
      queue.push(request);
      queueWrite(queue);
      requestMessage.textContent = 'You are offline. Your request is saved on this device and will sync when online.';
      requestForm.reset();
    } else {
      requestMessage.textContent = error.message;
    }
  } finally {
    submit.disabled = false;
  }
});

async function signOut() {
  try {
    await api('/api/auth/logout', { method: 'POST' });
    if (currentUser) sessionStorage.removeItem(requestsCacheKey(currentUser.id));
    requestCache = [];
    showAuth();
  } catch (error) {
    authMessage.textContent = `You could not be signed out: ${error.message}`;
  }
}

document.querySelector('#logout-button').addEventListener('click', signOut);
for (const button of document.querySelectorAll('[data-signout]')) button.addEventListener('click', signOut);

document.querySelector('#vet-applications-list').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-review-status]');
  if (!button) return;
  button.disabled = true;
  const message = document.querySelector('#admin-message');
  message.textContent = 'Saving review decision…';
  try {
    await api(`/api/admin/vet-applications/${encodeURIComponent(button.dataset.reviewUser)}/review`, {
      method: 'POST',
      body: JSON.stringify({ status: button.dataset.reviewStatus }),
    });
    message.textContent = `Application ${button.dataset.reviewStatus}.`;
    await loadVetApplications();
  } catch (error) {
    message.textContent = `Review could not be saved: ${error.message}`;
    button.disabled = false;
  }
});

document.addEventListener('click', (event) => {
  const trigger = event.target.closest('[data-section]');
  if (trigger) setSection(trigger.dataset.section);
});

document.querySelector('#dashboard-search').addEventListener('input', renderRequests);
mobileMenu.addEventListener('click', () => {
  const open = !sidebar.classList.contains('is-open');
  sidebar.classList.toggle('is-open', open);
  sidebarScrim.hidden = !open;
  mobileMenu.setAttribute('aria-expanded', String(open));
});
sidebarScrim.addEventListener('click', () => setSection(document.querySelector('[data-page].is-visible')?.dataset.page || 'dashboard'));

document.addEventListener('submit', (event) => {
  if (event.target === loginForm || event.target === registerForm || event.target === requestForm) return;
  event.preventDefault();
});

function updateNetworkStatus() {
  if (currentUser) queueWrite(queueRead());
}

window.addEventListener('online', () => {
  updateNetworkStatus();
  syncQueue();
});
window.addEventListener('offline', updateNetworkStatus);

api('/api/me')
  .then((result) => {
    if (result.user) openDashboard(result.user);
    else showAuth();
  })
  .catch((error) => {
    let cachedUser;
    if (!navigator.onLine) {
      try {
        cachedUser = JSON.parse(sessionStorage.getItem(OFFLINE_USER_KEY) || 'null');
      } catch {
        cachedUser = null;
      }
    }
    if (cachedUser && typeof cachedUser.id === 'string' && typeof cachedUser.fullName === 'string') {
      openDashboard(cachedUser);
    } else {
      showAuth();
      authMessage.textContent = `Connect could not check your account: ${error.message}`;
    }
  });

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch((error) => {
    console.error('Offline app setup failed:', error);
  });
}
