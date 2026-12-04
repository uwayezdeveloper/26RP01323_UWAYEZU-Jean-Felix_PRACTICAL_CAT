'use strict';

const form = document.querySelector('#request-form');
const message = document.querySelector('#form-message');
const networkStatus = document.querySelector('#network-status');
const lookupForm = document.querySelector('#lookup-form');
const requestList = document.querySelector('#request-list');
const QUEUE_KEY = 'connect-offline-queue-v1';

function queueRead() {
  try {
    const value = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function queueWrite(queue) {
  localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
  networkStatus.textContent = navigator.onLine
    ? `Online · ${queue.length} queued`
    : `Offline · ${queue.length} queued`;
}

function makeRequest(formData) {
  return {
    clientId: crypto.randomUUID(),
    farmerName: formData.get('farmerName').trim(),
    phone: formData.get('phone').trim(),
    district: formData.get('district'),
    animalType: formData.get('animalType'),
    urgency: formData.get('urgency'),
    symptoms: formData.get('symptoms').trim(),
  };
}

async function submitRequest(request) {
  if (!navigator.onLine) throw new Error('offline');
  const response = await fetch('/api/sync', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requests: [request] }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || 'Request could not be sent');
  return body;
}

async function syncQueue() {
  if (!navigator.onLine) return;
  const queue = queueRead();
  if (queue.length === 0) {
    queueWrite(queue);
    return;
  }
  try {
    const response = await fetch('/api/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requests: queue }),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || 'Sync failed');
    queueWrite([]);
    message.textContent = `Synced ${body.synced} offline request(s); ${body.duplicates} already received.`;
  } catch (error) {
    message.textContent = `Sync will retry: ${error.message}`;
  }
}

function escapeText(value) {
  const element = document.createElement('span');
  element.textContent = value;
  return element.innerHTML;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const request = makeRequest(new FormData(form));
  try {
    const result = await submitRequest(request);
    message.textContent = result.duplicate
      ? `This request was already received and assigned to ${result.request.assignedVetName}.`
      : `Request sent and assigned to ${result.request.assignedVetName}.`;
    form.reset();
  } catch (error) {
    if (error.message === 'offline') {
      const queue = queueRead();
      queue.push(request);
      queueWrite(queue);
      message.textContent = 'You are offline. The request is saved on this phone and will sync when online.';
      form.reset();
    } else {
      message.textContent = error.message;
    }
  }
});

lookupForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const phone = new FormData(lookupForm).get('phone').trim();
  requestList.replaceChildren();
  try {
    const response = await fetch(`/api/requests?phone=${encodeURIComponent(phone)}`);
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || 'Could not load requests');
    for (const request of body.requests) {
      const item = document.createElement('li');
      item.innerHTML = `<strong>${escapeText(request.animalType)} · ${escapeText(request.status)}</strong><br>${escapeText(request.district)} · Vet: ${escapeText(request.assignedVetName || 'pending')}<br>${escapeText(request.vetAdvice || request.symptoms)}`;
      requestList.append(item);
    }
    if (body.requests.length === 0) requestList.textContent = 'No requests found for that phone number.';
  } catch (error) {
    requestList.textContent = error.message;
  }
});

function updateNetworkStatus() {
  queueWrite(queueRead());
}

window.addEventListener('online', () => {
  updateNetworkStatus();
  syncQueue();
});
window.addEventListener('offline', updateNetworkStatus);
updateNetworkStatus();
syncQueue();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch((error) => {
    message.textContent = `Offline app setup failed: ${error.message}`;
  });
}
