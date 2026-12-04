'use strict';

const { promisify } = require('node:util');
const {
  createHash,
  randomBytes,
  scrypt: scryptCallback,
  timingSafeEqual,
} = require('node:crypto');

const scrypt = promisify(scryptCallback);
const SESSION_COOKIE = 'connect_session';
const DEFAULT_SESSION_SECONDS = 60 * 60 * 24;
const REMEMBERED_SESSION_SECONDS = DEFAULT_SESSION_SECONDS * 7;

function hashSessionToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function parseCookies(header = '') {
  const cookies = new Map();
  for (const pair of header.split(';')) {
    const separator = pair.indexOf('=');
    if (separator < 1) continue;
    const name = pair.slice(0, separator).trim();
    const value = pair.slice(separator + 1).trim();
    if (name) cookies.set(name, value);
  }
  return cookies;
}

function sessionCookie(token, maxAge) {
  const secure = process.env.COOKIE_SECURE === 'true' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
}

function clearSessionCookie() {
  const secure = process.env.COOKIE_SECURE === 'true' ? '; Secure' : '';
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`;
}

function publicUser(user) {
  return {
    id: user.id,
    fullName: user.fullName,
    email: user.email,
    phone: user.phone,
    district: user.district,
    role: user.role || 'farmer',
    vetStatus: user.vetStatus || null,
    createdAt: user.createdAt,
  };
}

async function createPasswordHash(password) {
  const salt = randomBytes(16);
  const derivedKey = await scrypt(password, salt, 32);
  return `${salt.toString('hex')}:${derivedKey.toString('hex')}`;
}

async function verifyPassword(password, passwordHash) {
  const [saltHex, keyHex] = passwordHash.split(':');
  if (!/^[0-9a-f]{32}$/i.test(saltHex) || !/^[0-9a-f]{64}$/i.test(keyHex)) return false;
  const expected = Buffer.from(keyHex, 'hex');
  const actual = await scrypt(password, Buffer.from(saltHex, 'hex'), expected.length);
  return timingSafeEqual(expected, actual);
}

function validateCredentials(value, registration = false) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'Request must be a JSON object';
  if (typeof value.email !== 'string' || value.email.trim().length > 254
    || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.email.trim())) return 'Enter a valid email address';
  if (typeof value.password !== 'string' || value.password.length > 128
    || value.password.length < (registration ? 10 : 1)) {
    return registration ? 'Password must be at least 10 characters' : 'Invalid email or password';
  }
  if (!registration) return null;
  if (typeof value.fullName !== 'string' || value.fullName.trim().length < 2 || value.fullName.trim().length > 120) {
    return 'Full name must be between 2 and 120 characters';
  }
  if (typeof value.phone !== 'string' || !/^\+?[0-9]{9,15}$/.test(value.phone.trim())) {
    return 'Phone must contain 9 to 15 digits, optionally prefixed by +';
  }
  if (typeof value.district !== 'string' || !/^[\p{L} .'-]{2,80}$/u.test(value.district.trim())) {
    return 'Choose a valid district';
  }
  const role = value.role || 'farmer';
  if (!['farmer', 'veterinarian'].includes(role)) return 'Choose farmer or veterinarian';
  if (role === 'veterinarian') {
    if (!['application/pdf', 'image/jpeg', 'image/png'].includes(value.documentMime)) {
      return 'Upload a PDF, JPEG or PNG supporting document';
    }
    if (typeof value.documentData !== 'string' || value.documentData.length < 1) {
      return 'A supporting document is required for veterinarian registration';
    }
  }
  return null;
}

function newSessionToken() {
  return randomBytes(32).toString('base64url');
}

module.exports = {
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
};
