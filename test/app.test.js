'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { createServer } = require('../src/server');
const { createFileStore, createMysqlStore } = require('../src/store');
const { createPasswordHash, hashSessionToken } = require('../src/auth');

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
let farmerCookie;
let adminCookie;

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
  const farmer = await store.createUser({
    fullName: 'Mukamana Alice',
    email: `api-test-${Date.now()}@example.test`,
    phone: '0788123456',
    district: 'Gakenke',
    passwordHash: await createPasswordHash('test-only-password'),
  });
  const token = randomBytes(32).toString('base64url');
  await store.createSession(hashSessionToken(token), farmer.id, Date.now() + 60_000);
  farmerCookie = `connect_session=${token}`;
  const admin = await store.createUser({
    fullName: 'Test Administrator',
    email: `admin-test-${Date.now()}@example.test`,
    phone: '',
    district: '',
    role: 'admin',
    passwordHash: await createPasswordHash('test-only-admin-password'),
  });
  const adminToken = randomBytes(32).toString('base64url');
  await store.createSession(hashSessionToken(adminToken), admin.id, Date.now() + 60_000);
  adminCookie = `connect_session=${adminToken}`;
});

after(async () => {
  if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  if (store) await store.close();
  if (directory) await fs.rm(directory, { recursive: true, force: true });
});

async function request(pathname, options = {}) {
  const { unauthenticated, ...requestOptions } = options;
  const response = await fetch(`${base}${pathname}`, {
    ...requestOptions,
    headers: {
      ...(!unauthenticated ? { cookie: farmerCookie } : {}),
      ...requestOptions.headers,
    },
  });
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
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...VALID_REQUEST, symptoms: '' }),
  });
  assert.equal(response.status, 400);
  assert.match(body.error, /symptoms/);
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
  assert.equal((await store.listRequests('0788123456')).filter((item) => item.clientId === input.clientId).length, 1);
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

test('care records cannot be read or submitted without a farmer session', async () => {
  const lookup = await request('/api/requests?phone=0788123456', { unauthenticated: true });
  const submission = await request('/api/requests', {
    unauthenticated: true,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(VALID_REQUEST),
  });
  const offlineSync = await request('/api/sync', {
    unauthenticated: true,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requests: [{ ...VALID_REQUEST, clientId: '98193f84-89de-4867-aedf-88072f34ed6c' }] }),
  });
  assert.equal(lookup.response.status, 401);
  assert.equal(submission.response.status, 401);
  assert.equal(offlineSync.response.status, 401);
});

test('offline request IDs cannot expose another farmer account', async () => {
  const clientId = 'c0d42b21-7d7a-42e5-99ae-2892d5aee4fd';
  const requestBody = { ...VALID_REQUEST, clientId };
  const first = await request('/api/sync', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requests: [requestBody] }),
  });
  assert.equal(first.response.status, 200);

  const registered = await request('/api/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      fullName: 'Another Farmer',
      email: `another.${Date.now()}@example.test`,
      phone: '0788123457',
      district: 'Gakenke',
      password: 'secure-passphrase-2026',
    }),
  });
  const otherCookie = registered.response.headers.get('set-cookie').split(';', 1)[0];
  const crossAccount = await request('/api/sync', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: otherCookie },
    body: JSON.stringify({ requests: [requestBody] }),
  });
  assert.equal(registered.response.status, 201);
  assert.equal(crossAccount.response.status, 409);
  assert.doesNotMatch(JSON.stringify(crossAccount.body), /Mukamana Alice/);
});

test('farmers can create accounts, sign in, and sign out with private sessions', async () => {
  const credentials = {
    fullName: 'Mukamana Alice',
    email: `Alice.${Date.now()}@Example.com`,
    phone: '0788123456',
    district: 'Gakenke',
    password: 'secure-passphrase-2026',
  };
  const created = await request('/api/auth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(credentials),
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.body.user.email, credentials.email.toLowerCase());
  assert.equal(Object.hasOwn(created.body.user, 'passwordHash'), false);
  const cookie = created.response.headers.get('set-cookie').split(';', 1)[0];
  assert.match(created.response.headers.get('set-cookie'), /HttpOnly/);
  assert.match(created.response.headers.get('set-cookie'), /SameSite=Lax/);
  assert.equal((await request('/api/me', { headers: { cookie } })).body.user.id, created.body.user.id);

  const denied = await request('/api/me/requests', { unauthenticated: true });
  assert.equal(denied.response.status, 401);
  const submitted = await request('/api/requests', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ ...VALID_REQUEST, farmerName: 'Changed Name', phone: '0788999999', district: 'Musanze' }),
  });
  assert.equal(submitted.response.status, 201);
  assert.equal(submitted.body.request.farmerName, credentials.fullName);
  assert.equal(submitted.body.request.phone, credentials.phone);
  assert.equal(submitted.body.request.district, credentials.district);

  const ownRequests = await request('/api/me/requests', { headers: { cookie } });
  assert.equal(ownRequests.response.status, 200);
  assert.equal(ownRequests.body.requests.length, 1);
  assert.equal(ownRequests.body.requests[0].id, submitted.body.request.id);

  const logout = await request('/api/auth/logout', { method: 'POST', headers: { cookie } });
  assert.equal(logout.response.status, 200);
  assert.equal((await request('/api/me', { headers: { cookie } })).body.user, null);

  const signedIn = await request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: credentials.email, password: credentials.password, rememberMe: false }),
  });
  assert.equal(signedIn.response.status, 200);
  assert.match(signedIn.response.headers.get('set-cookie'), /Max-Age=86400/);
  const badPassword = await request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: credentials.email, password: 'incorrect-password' }),
  });
  assert.equal(badPassword.response.status, 401);
  assert.equal(badPassword.body.error, 'Invalid email or password');
});

test('account registration rejects weak passwords and duplicate email addresses', async () => {
  const credentials = {
    fullName: 'Mukamana Alice',
    email: `duplicate.${Date.now()}@example.com`,
    phone: '0788123456',
    district: 'Gakenke',
    password: 'short',
  };
  const weak = await request('/api/auth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(credentials),
  });
  assert.equal(weak.response.status, 400);
  assert.match(weak.body.error, /10 characters/);

  const valid = { ...credentials, password: 'long-enough-password' };
  const first = await request('/api/auth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(valid),
  });
  const duplicate = await request('/api/auth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(valid),
  });
  assert.equal(first.response.status, 201);
  assert.equal(duplicate.response.status, 409);

  const publicAdmin = await request('/api/auth/register', {
    method: 'POST',
    unauthenticated: true,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...valid, email: `public-admin-${Date.now()}@example.test`, role: 'admin' }),
  });
  assert.equal(publicAdmin.response.status, 400);
  assert.match(publicAdmin.body.error, /Choose farmer or veterinarian/);
});

test('veterinarian applications stay pending until an administrator approves them', async () => {
  const credentials = {
    fullName: 'Test Veterinarian',
    email: `vet-approval-${Date.now()}@example.test`,
    phone: '0788123460',
    district: 'Gakenke',
    password: 'secure-vet-passphrase-2026',
    role: 'veterinarian',
    documentMime: 'application/pdf',
    documentData: Buffer.from('%PDF-1.4\nQualification evidence\n%%EOF').toString('base64'),
  };
  const submitted = await request('/api/auth/register', {
    method: 'POST',
    unauthenticated: true,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(credentials),
  });
  assert.equal(submitted.response.status, 202);
  assert.equal(submitted.body.user.role, 'veterinarian');
  assert.equal(submitted.body.user.vetStatus, 'pending');
  assert.equal(submitted.response.headers.get('set-cookie'), null);

  const pendingLogin = await request('/api/auth/login', {
    method: 'POST',
    unauthenticated: true,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: credentials.email, password: credentials.password }),
  });
  assert.equal(pendingLogin.response.status, 403);
  assert.match(pendingLogin.body.error, /awaiting administrator review/);

  const farmerQueue = await request('/api/admin/vet-applications', {
    headers: { cookie: farmerCookie },
  });
  const adminQueue = await request('/api/admin/vet-applications', {
    headers: { cookie: adminCookie },
  });
  assert.equal(farmerQueue.response.status, 403);
  assert.equal(adminQueue.response.status, 200);
  const application = adminQueue.body.applications.find((item) => item.email === credentials.email);
  assert.ok(application);

  const document = await request(`/api/admin/vet-applications/${application.id}/document`, {
    headers: { cookie: adminCookie },
  });
  assert.equal(document.response.status, 200);
  assert.equal(document.response.headers.get('content-type'), 'application/pdf');
  assert.match(document.body, /Qualification evidence/);

  const approved = await request(`/api/admin/vet-applications/${application.id}/review`, {
    method: 'POST',
    headers: { cookie: adminCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'approved' }),
  });
  assert.equal(approved.response.status, 200);

  const approvedLogin = await request('/api/auth/login', {
    method: 'POST',
    unauthenticated: true,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: credentials.email, password: credentials.password }),
  });
  assert.equal(approvedLogin.response.status, 200);
  assert.equal(approvedLogin.body.user.role, 'veterinarian');
  assert.equal(approvedLogin.body.user.vetStatus, 'approved');
  assert.equal(approvedLogin.response.headers.get('set-cookie').includes('connect_session='), true);

  const vetFarmerAction = await request('/api/requests', {
    method: 'POST',
    headers: {
      cookie: approvedLogin.response.headers.get('set-cookie').split(';', 1)[0],
      'content-type': 'application/json',
    },
    body: JSON.stringify(VALID_REQUEST),
  });
  assert.equal(vetFarmerAction.response.status, 403);

  const removedDocument = await request(`/api/admin/vet-applications/${application.id}/document`, {
    headers: { cookie: adminCookie },
  });
  assert.equal(removedDocument.response.status, 404);
});

test('rejected veterinarian applications cannot sign in and invalid documents are rejected', async () => {
  const invalidDocument = await request('/api/auth/register', {
    method: 'POST',
    unauthenticated: true,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      fullName: 'Invalid Document Vet',
      email: `vet-invalid-${Date.now()}@example.test`,
      phone: '0788123461',
      district: 'Gakenke',
      password: 'secure-vet-passphrase-2026',
      role: 'veterinarian',
      documentMime: 'application/pdf',
      documentData: Buffer.from('not a PDF').toString('base64'),
    }),
  });
  assert.equal(invalidDocument.response.status, 400);
  assert.match(invalidDocument.body.error, /valid PDF, JPEG or PNG/);

  const credentials = {
    fullName: 'Rejected Veterinarian',
    email: `vet-rejected-${Date.now()}@example.test`,
    phone: '0788123462',
    district: 'Musanze',
    password: 'secure-vet-passphrase-2026',
    role: 'veterinarian',
    documentMime: 'image/jpeg',
    documentData: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
  };
  const submitted = await request('/api/auth/register', {
    method: 'POST',
    unauthenticated: true,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(credentials),
  });
  assert.equal(submitted.response.status, 202);
  const application = (await request('/api/admin/vet-applications', {
    headers: { cookie: adminCookie },
  })).body.applications.find((item) => item.email === credentials.email);
  const rejected = await request(`/api/admin/vet-applications/${application.id}/review`, {
    method: 'POST',
    headers: { cookie: adminCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'rejected' }),
  });
  assert.equal(rejected.response.status, 200);
  const login = await request('/api/auth/login', {
    method: 'POST',
    unauthenticated: true,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: credentials.email, password: credentials.password }),
  });
  assert.equal(login.response.status, 403);
  assert.match(login.body.error, /not approved/);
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
  assert.match(page.body, /Design and Implement a Digital Platform to Connect Farmers and Veterinarians in Rwanda/);
  assert.match(page.body, /Create account/);
  assert.match(page.body, /name="role"/);
  assert.match(page.body, /Supporting qualification document/);
  assert.match(page.body, /id="admin-view"/);
  assert.match(page.body, /data-page="dashboard"/);
  assert.match(page.body, /New care request/);
  assert.doesNotMatch(page.body, /art-cow|story-art/);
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
