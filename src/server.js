'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createFileStore, createMysqlStore } = require('./store');
const {
  DEFAULT_SESSION_SECONDS,
  REMEMBERED_SESSION_SECONDS,
  clearSessionCookie,
  createPasswordHash,
  hashSessionToken,
  newSessionToken,
  parseCookies,
  publicUser,
  sessionCookie,
  validateCredentials,
  verifyPassword,
} = require('./auth');

const VERSION = '1.0.0';
const PORT = Number(process.env.PORT || 3000);
const MAX_BODY_BYTES = 32 * 1024;
const MAX_REGISTRATION_BODY_BYTES = 3 * 1024 * 1024;
const MAX_VET_DOCUMENT_BYTES = 2 * 1024 * 1024;
const URGENCIES = new Set(['low', 'normal', 'high', 'emergency']);
const STATUSES = new Set(['in_progress', 'resolved', 'cancelled']);
const STATIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/sw.js', ['sw.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json']],
]);
const counters = new Map();

function sendJson(response, status, body) {
  const data = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(data);
}

function setSecurityHeaders(response) {
  response.setHeader('content-security-policy', "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
  response.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
  response.setHeader('x-content-type-options', 'nosniff');
  response.setHeader('x-frame-options', 'DENY');
}

async function authenticatedUser(request, store) {
  const token = parseCookies(request.headers.cookie).get('connect_session');
  if (!token || !/^[A-Za-z0-9_-]{40,50}$/.test(token)) return null;
  return store.findSession(hashSessionToken(token));
}

function recordRequest(method, status) {
  const key = `${method} ${status}`;
  counters.set(key, (counters.get(key) || 0) + 1);
}

async function readJson(request, maxBytes = MAX_BODY_BYTES) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) {
      const error = new Error('Request body is too large');
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const error = new Error('Request body must be valid JSON');
    error.statusCode = 400;
    throw error;
  }
}

function decodeVetDocument(value) {
  const { documentData, documentMime } = value;
  if (typeof documentData !== 'string'
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(documentData)) {
    return null;
  }
  const data = Buffer.from(documentData, 'base64');
  if (data.length === 0 || data.length > MAX_VET_DOCUMENT_BYTES || data.toString('base64') !== documentData) return null;
  const validSignature = {
    'application/pdf': data.subarray(0, 5).toString('ascii') === '%PDF-',
    'image/jpeg': data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff,
    'image/png': data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  }[documentMime];
  return validSignature ? data : null;
}

async function requireRole(request, response, store, role) {
  const user = await authenticatedUser(request, store);
  if (!user) {
    sendJson(response, 401, { error: 'Sign in is required' });
    return null;
  }
  if (user.role !== role) {
    sendJson(response, 403, { error: 'This account does not have permission to access this resource' });
    return null;
  }
  return user;
}

async function ensureConfiguredAdmin(store) {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase() || '';
  const password = process.env.ADMIN_PASSWORD || '';
  if (!email && !password) return;
  if (!email || !password) throw new Error('Set both ADMIN_EMAIL and ADMIN_PASSWORD to configure the administrator account');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('ADMIN_EMAIL must be a valid email address');
  if (password.length < 16 || password.length > 128) {
    throw new Error('ADMIN_PASSWORD must be between 16 and 128 characters');
  }

  const existing = await store.findUserByEmail(email);
  if (existing) {
    if (existing.role !== 'admin') throw new Error('ADMIN_EMAIL is already used by a non-administrator account');
    return;
  }
  await store.createUser({
    fullName: 'Platform Administrator',
    email,
    phone: '',
    district: '',
    role: 'admin',
    passwordHash: await createPasswordHash(password),
  });
}

function validateRequest(value, requireClientId = false) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'Request must be a JSON object';
  const fields = ['farmerName', 'phone', 'district', 'animalType', 'symptoms', 'urgency'];
  for (const field of fields) {
    if (typeof value[field] !== 'string' || value[field].trim() === '') return `${field} is required`;
  }
  if (value.farmerName.length > 120 || value.animalType.length > 40 || value.symptoms.length > 2000) {
    return 'One or more fields exceed the allowed length';
  }
  if (!/^\+?[0-9]{9,15}$/.test(value.phone)) return 'phone must contain 9 to 15 digits, optionally prefixed by +';
  if (!/^[\p{L} .'-]{2,80}$/u.test(value.district)) return 'district contains unsupported characters';
  if (!URGENCIES.has(value.urgency)) return 'urgency must be low, normal, high or emergency';
  if (requireClientId && (typeof value.clientId !== 'string' || !/^[0-9a-f-]{36}$/i.test(value.clientId))) {
    return 'clientId must be a UUID';
  }
  if (value.clientId !== undefined && !/^[0-9a-f-]{36}$/i.test(value.clientId)) return 'clientId must be a UUID';
  return null;
}

function createHandler({ store, token = process.env.VET_API_TOKEN, environment = process.env.APP_ENV || 'local' }) {
  if (!store) throw new Error('A data store must be provided');

  return async (request, response) => {
    let status = 500;
    setSecurityHeaders(response);
    try {
      const pathname = new URL(request.url, 'http://localhost').pathname;
      if (request.method === 'GET' && pathname === '/health') {
        status = 200;
        return sendJson(response, status, {
          status: 'ok',
          service: 'rwanda-connect',
          version: VERSION,
          database: store.kind || 'file',
          environment,
          hostname: os.hostname(),
        });
      }
      if (request.method === 'GET' && pathname === '/ready') {
        try {
          const ready = await store.ready();
          status = ready ? 200 : 503;
          return sendJson(response, status, { ready, database: store.kind || 'file' });
        } catch (error) {
          console.error(JSON.stringify({ level: 'error', message: `readiness check failed: ${error.message}` }));
          status = 503;
          return sendJson(response, status, { ready: false, database: store.kind || 'file' });
        }
      }
      if (request.method === 'GET' && pathname === '/metrics') {
        status = 200;
        response.writeHead(status, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
        const lines = [
          '# HELP connect_http_requests_total HTTP requests by method and status.',
          '# TYPE connect_http_requests_total counter',
          ...Array.from(counters, ([key, value]) => {
            const [method, code] = key.split(' ');
            return `connect_http_requests_total{method="${method}",status="${code}"} ${value}`;
          }),
        ];
        response.end(`${lines.join('\n')}\n`);
        return;
      }
      if (request.method === 'GET' && pathname === '/api/me') {
        const user = await authenticatedUser(request, store);
        status = 200;
        return sendJson(response, status, { user: user ? publicUser(user) : null });
      }
      if (request.method === 'POST' && pathname === '/api/auth/register') {
        const value = await readJson(request, MAX_REGISTRATION_BODY_BYTES);
        const validationError = validateCredentials(value, true);
        if (validationError) {
          status = 400;
          return sendJson(response, status, { error: validationError });
        }
        const role = value.role || 'farmer';
        const documentData = role === 'veterinarian' ? decodeVetDocument(value) : null;
        if (role === 'veterinarian' && !documentData) {
          status = 400;
          return sendJson(response, status, {
            error: `Supporting document must be a valid PDF, JPEG or PNG no larger than ${MAX_VET_DOCUMENT_BYTES / 1024 / 1024} MB`,
          });
        }
        let user;
        try {
          user = await store.createUser({
            fullName: value.fullName.trim(),
            email: value.email.trim().toLowerCase(),
            phone: value.phone.trim(),
            district: value.district.trim(),
            passwordHash: await createPasswordHash(value.password),
            role,
            ...(role === 'veterinarian' ? {
              documentMime: value.documentMime,
              documentData: documentData.toString('base64'),
            } : {}),
          });
        } catch (error) {
          if (error.code !== 'EMAIL_EXISTS') throw error;
          status = 409;
          return sendJson(response, status, { error: error.message });
        }
        if (role === 'veterinarian') {
          status = 202;
          return sendJson(response, status, {
            user: publicUser(user),
            pendingReview: true,
            message: 'Your veterinarian application was submitted for administrator review',
          });
        }
        const token = newSessionToken();
        const sessionSeconds = REMEMBERED_SESSION_SECONDS;
        await store.createSession(hashSessionToken(token), user.id, Date.now() + sessionSeconds * 1000);
        response.setHeader('set-cookie', sessionCookie(token, sessionSeconds));
        status = 201;
        return sendJson(response, status, { user: publicUser(user) });
      }
      if (request.method === 'POST' && pathname === '/api/auth/login') {
        const value = await readJson(request);
        const validationError = validateCredentials(value);
        if (validationError) {
          status = 400;
          return sendJson(response, status, { error: validationError });
        }
        const user = await store.findUserByEmail(value.email.trim().toLowerCase());
        if (!user || !(await verifyPassword(value.password, user.passwordHash))) {
          status = 401;
          return sendJson(response, status, { error: 'Invalid email or password' });
        }
        if (user.role === 'veterinarian' && user.vetStatus !== 'approved') {
          status = 403;
          return sendJson(response, status, {
            error: user.vetStatus === 'rejected'
              ? 'Your veterinarian application was not approved'
              : 'Your veterinarian application is awaiting administrator review',
          });
        }
        const token = newSessionToken();
        const sessionSeconds = value.rememberMe === true ? REMEMBERED_SESSION_SECONDS : DEFAULT_SESSION_SECONDS;
        await store.createSession(hashSessionToken(token), user.id, Date.now() + sessionSeconds * 1000);
        response.setHeader('set-cookie', sessionCookie(token, sessionSeconds));
        status = 200;
        return sendJson(response, status, { user: publicUser(user) });
      }
      if (request.method === 'POST' && pathname === '/api/auth/logout') {
        const token = parseCookies(request.headers.cookie).get('connect_session');
        if (token && /^[A-Za-z0-9_-]{40,50}$/.test(token)) {
          await store.deleteSession(hashSessionToken(token));
        }
        response.setHeader('set-cookie', clearSessionCookie());
        status = 200;
        return sendJson(response, status, { loggedOut: true });
      }
      if (request.method === 'GET' && pathname === '/api/admin/vet-applications') {
        const admin = await requireRole(request, response, store, 'admin');
        if (!admin) {
          status = response.statusCode;
          return;
        }
        status = 200;
        return sendJson(response, status, { applications: await store.listVetApplications() });
      }
      const documentMatch = pathname.match(/^\/api\/admin\/vet-applications\/([0-9a-f-]{36})\/document$/i);
      if (request.method === 'GET' && documentMatch) {
        const admin = await requireRole(request, response, store, 'admin');
        if (!admin) {
          status = response.statusCode;
          return;
        }
        const document = await store.getVetApplicationDocument(documentMatch[1]);
        if (!document) {
          status = 404;
          return sendJson(response, status, { error: 'Pending supporting document not found' });
        }
        const extension = {
          'application/pdf': 'pdf',
          'image/jpeg': 'jpg',
          'image/png': 'png',
        }[document.mimeType];
        status = 200;
        response.writeHead(status, {
          'content-type': document.mimeType,
          'content-disposition': `attachment; filename="veterinarian-document.${extension}"`,
          'content-length': document.data.length,
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
        });
        response.end(document.data);
        return;
      }
      const reviewMatch = pathname.match(/^\/api\/admin\/vet-applications\/([0-9a-f-]{36})\/review$/i);
      if (request.method === 'POST' && reviewMatch) {
        const admin = await requireRole(request, response, store, 'admin');
        if (!admin) {
          status = response.statusCode;
          return;
        }
        const value = await readJson(request);
        if (!['approved', 'rejected'].includes(value.status)) {
          status = 400;
          return sendJson(response, status, { error: 'status must be approved or rejected' });
        }
        const reviewed = await store.reviewVetApplication(reviewMatch[1], admin.id, value.status);
        if (!reviewed) {
          status = 409;
          return sendJson(response, status, { error: 'Application is no longer pending review' });
        }
        status = 200;
        return sendJson(response, status, { reviewed: true, status: value.status });
      }
      if (request.method === 'GET' && pathname === '/api/me/requests') {
        const user = await requireRole(request, response, store, 'farmer');
        if (!user) {
          status = response.statusCode;
          return;
        }
        status = 200;
        return sendJson(response, status, { requests: await store.listUserRequests(user.id) });
      }
      if (request.method === 'GET' && pathname === '/api/vets') {
        const district = new URL(request.url, 'http://localhost').searchParams.get('district') || undefined;
        status = 200;
        return sendJson(response, status, { vets: await store.listVets(district) });
      }
      if (request.method === 'GET' && pathname === '/api/requests') {
        const user = await requireRole(request, response, store, 'farmer');
        if (!user) {
          status = response.statusCode;
          return;
        }
        status = 200;
        return sendJson(response, status, { requests: await store.listUserRequests(user.id) });
      }
      if (request.method === 'GET' && pathname === '/api/stats') {
        status = 200;
        return sendJson(response, status, await store.stats());
      }
      if (request.method === 'POST' && (pathname === '/api/requests' || pathname === '/api/sync')) {
        const value = await readJson(request);
        const user = await requireRole(request, response, store, 'farmer');
        if (!user) {
          status = response.statusCode;
          return;
        }
        const sync = pathname === '/api/sync';
        const values = sync ? (Array.isArray(value.requests) ? value.requests : [value]) : [value];
        if (values.length < 1 || values.length > 50) {
          status = 400;
          return sendJson(response, status, { error: 'A sync batch must contain between 1 and 50 requests' });
        }
        const results = [];
        for (const entry of values) {
          const submitted = {
            ...entry,
            farmerName: user.fullName,
            phone: user.phone,
            district: user.district,
            userId: user.id,
          };
          const validationError = validateRequest(submitted, sync);
          if (validationError) {
            status = 400;
            return sendJson(response, status, { error: validationError });
          }
          let result;
          try {
            result = await store.createRequest(submitted);
          } catch (error) {
            if (error.code !== 'CLIENT_ID_CONFLICT') throw error;
            status = 409;
            return sendJson(response, status, { error: 'This offline request ID belongs to another account' });
          }
          if (!result) {
            status = 422;
            return sendJson(response, status, { error: `No available veterinarian in ${entry.district}` });
          }
          results.push(result);
        }
        status = sync ? 200 : (results[0].duplicate ? 200 : 201);
        return sendJson(response, status, sync
          ? { synced: results.filter((item) => !item.duplicate).length, duplicates: results.filter((item) => item.duplicate).length, requests: results.map((item) => item.request) }
          : { ...results[0] });
      }
      const requestMatch = pathname.match(/^\/api\/requests\/([0-9a-f-]{36})$/i);
      if (request.method === 'PATCH' && requestMatch) {
        if (!token || request.headers['x-api-token'] !== token) {
          status = 401;
          return sendJson(response, status, { error: 'Valid veterinarian API token required' });
        }
        const update = await readJson(request);
        if (!STATUSES.has(update.status)) {
          status = 400;
          return sendJson(response, status, { error: 'status must be in_progress, resolved or cancelled' });
        }
        if (update.vetAdvice !== undefined && (typeof update.vetAdvice !== 'string' || update.vetAdvice.length > 2000)) {
          status = 400;
          return sendJson(response, status, { error: 'vetAdvice must be a string of at most 2000 characters' });
        }
        const updated = await store.updateRequest(requestMatch[1], update);
        status = updated ? 200 : 404;
        return sendJson(response, status, updated || { error: 'Request not found' });
      }
      if (request.method === 'GET' && STATIC_FILES.has(pathname)) {
        const [filename, contentType] = STATIC_FILES.get(pathname);
        const filePath = path.join(__dirname, '..', 'public', filename);
        const data = await fs.readFile(filePath);
        status = 200;
        response.writeHead(status, {
          'content-type': contentType,
          'content-length': data.length,
          'cache-control': pathname === '/sw.js' || pathname === '/' ? 'no-cache' : 'public, max-age=300',
        });
        response.end(data);
        return;
      }
      status = 404;
      sendJson(response, status, { error: 'Not found' });
    } catch (error) {
      status = error.statusCode || 500;
      if (status >= 500) console.error(JSON.stringify({ level: 'error', message: error.message }));
      sendJson(response, status, { error: status >= 500 ? 'Internal server error' : error.message });
    } finally {
      recordRequest(request.method, status);
    }
  };
}

function createServer(options = {}) {
  const store = options.store || (process.env.DATABASE_URL
    ? createMysqlStore(process.env.DATABASE_URL)
    : createFileStore());
  const server = http.createServer(createHandler({ ...options, store }));
  server.store = store;
  return server;
}

async function start() {
  const server = createServer();
  await server.store.init();
  await ensureConfiguredAdmin(server.store);
  server.listen(PORT, '0.0.0.0', () => {
    console.log(JSON.stringify({
      level: 'info',
      message: 'server listening',
      port: PORT,
      database: process.env.DATABASE_URL ? 'mysql' : 'file',
      version: VERSION,
      hostname: os.hostname(),
    }));
  });
  const stop = async () => {
    server.close(async (error) => {
      await server.store.close();
      if (error) {
        console.error(error);
        process.exitCode = 1;
      }
    });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (require.main === module) {
  start().catch((error) => {
    console.error(JSON.stringify({ level: 'fatal', message: error.message }));
    process.exitCode = 1;
  });
}

module.exports = { createHandler, createServer };
