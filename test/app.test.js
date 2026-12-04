'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../src/server');
const { createFileStore, createMysqlStore } = require('../src/store');

const VALID_REQUEST = {
  farmerName: 'Mukamana Alice',
  phone: '0788123456',
  district: 'Gakenke',
  animalType: 'Goat',
  symptoms: 'Coughing and nasal discharge',
  urgency: 'high',
};

let server;
let base;
let directory;
let store;

before(async () => {
  if (process.env.TEST_MYSQL_REQUIRED && !process.env.TEST_DATABASE_URL) {
    throw new Error('Set TEST_DATABASE_URL to a dedicated database whose name ends with _test');
  }
  if (process.env.TEST_DATABASE_URL && !new URL(process.env.TEST_DATABASE_URL).pathname.endsWith('_test')) {
    throw new Error('TEST_DATABASE_URL must point to a database ending in _test');
  }
  store = process.env.TEST_DATABASE_URL
    ? createMysqlStore(process.env.TEST_DATABASE_URL)
    : createFileStore(await fs.mkdtemp(path.join(os.tmpdir(), 'connect-tests-')));
  directory = process.env.TEST_DATABASE_URL ? null : store.directory;
  await store.init();
  if (process.env.TEST_DATABASE_URL) await store.resetForTests();
  server = createServer({ store, token: 'test-vet-token' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  if (store) await store.close();
  if (directory) await fs.rm(directory, { recursive: true, force: true });
});

async function request(pathname, options) {
  const response = await fetch(`${base}${pathname}`, options);
  const body = response.headers.get('content-type')?.includes('application/json')
    ? await response.json()
    : await response.text();
  return { response, body };
}

test('health endpoint identifies the local data store', async () => {
  const { response, body } = await request('/health');
  assert.equal(response.status, 200);
  assert.equal(body.status, 'ok');
  assert.equal(body.database, process.env.TEST_DATABASE_URL ? 'mysql' : 'file');
  assert.ok(body.hostname);
});

test('readiness checks the active data store', async () => {
  const { response, body } = await request('/ready');
  assert.equal(response.status, 200);
  assert.equal(body.ready, true);
});

test('veterinarians can be filtered by district', async () => {
  const { body } = await request('/api/vets?district=gakenke');
  assert.equal(body.vets.length, 2);
  assert.ok(body.vets.every((vet) => vet.district === 'Gakenke'));
});

test('valid farmer request is assigned to an available local veterinarian', async () => {
  const { response, body } = await request('/api/requests', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(VALID_REQUEST),
  });
  assert.equal(response.status, 201);
  assert.match(body.request.assignedVetName, /Dr\./);
  assert.equal(body.request.status, 'assigned');
});

test('invalid request fields are rejected', async () => {
  const { response, body } = await request('/api/requests', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...VALID_REQUEST, phone: 'bad' }),
  });
  assert.equal(response.status, 400);
  assert.match(body.error, /phone/);
});

test('offline sync is idempotent for a client UUID', async () => {
  const input = { ...VALID_REQUEST, clientId: '4c4a349d-4925-4afe-b305-80c2bc3c892a' };
  const options = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requests: [input] }) };
  const first = await request('/api/sync', options);
  const second = await request('/api/sync', options);
  assert.equal(first.response.status, 200);
  assert.equal(first.body.synced, 1);
  assert.equal(second.body.synced, 0);
  assert.equal(second.body.duplicates, 1);
  assert.equal((await request('/api/requests?phone=0788123456')).body.requests.filter((item) => item.clientId === input.clientId).length, 1);
});

test('veterinarian updates require a token and accept valid statuses', async () => {
  const created = await request('/api/requests', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...VALID_REQUEST, phone: '0788123457' }),
  });
  const update = { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'resolved', vetAdvice: 'Provide clean water and isolate the animal.' }) };
  const denied = await request(`/api/requests/${created.body.request.id}`, update);
  assert.equal(denied.response.status, 401);
  const accepted = await request(`/api/requests/${created.body.request.id}`, {
    ...update, headers: { ...update.headers, 'x-api-token': 'test-vet-token' },
  });
  assert.equal(accepted.response.status, 200);
  assert.equal(accepted.body.status, 'resolved');
});

test('metrics are emitted in Prometheus text format', async () => {
  const { response, body } = await request('/metrics');
  assert.equal(response.status, 200);
  assert.match(body, /# TYPE connect_http_requests_total counter/);
});

test('web app and service worker are served', async () => {
  const page = await request('/');
  const worker = await request('/sw.js');
  assert.equal(page.response.status, 200);
  assert.match(page.body, /Veterinary help/);
  assert.equal(worker.response.status, 200);
  assert.match(worker.body, /addEventListener/);
});

test('unlisted file paths are not served', async () => {
  const { response, body } = await request('/../../etc/passwd');
  assert.equal(response.status, 404);
  assert.equal(body.error, 'Not found');
});

test('requests are balanced across equally loaded veterinarians', async () => {
  const first = await request('/api/requests', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...VALID_REQUEST, district: 'Musanze', phone: '0788123458' }),
  });
  const second = await request('/api/requests', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...VALID_REQUEST, district: 'Musanze', phone: '0788123459' }),
  });
  assert.notEqual(first.body.request.assignedVetId, second.body.request.assignedVetId);
});

test('statistics count stored requests by status', async () => {
  const { body } = await request('/api/stats');
  assert.ok(body.total >= 3);
  assert.ok(body.byStatus.assigned >= 1);
  assert.equal(Object.values(body.byStatus).reduce((sum, count) => sum + count, 0), body.total);
});
