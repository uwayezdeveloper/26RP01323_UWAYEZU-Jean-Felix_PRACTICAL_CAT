'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const seedVets = require('../seed/vets.json');

const OPEN_STATUSES = ['assigned', 'in_progress'];

class FileStore {
  constructor(directory) {
    this.directory = directory;
    this.file = path.join(directory, 'state.json');
    this.state = null;
    this.queue = Promise.resolve();
    this.kind = 'file';
  }

  async init() {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o750 });
    try {
      this.state = JSON.parse(await fs.readFile(this.file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.state = { vets: seedVets.map((vet, index) => ({ id: index + 1, ...vet })), requests: [] };
      await this.persist();
    }
    this.state.users ||= [];
    this.state.sessions ||= [];
    this.state.vetApplications ||= [];
    for (const user of this.state.users) user.role ||= 'farmer';
    for (const request of this.state.requests) request.userId ||= null;
  }

  async persist() {
    const temporary = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(this.state, null, 2), { mode: 0o640 });
    await fs.rename(temporary, this.file);
  }

  serialize(operation) {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => {});
    return result;
  }

  async listVets(district) {
    const normalized = district?.toLowerCase();
    return this.state.vets
      .filter((vet) => vet.active && (!normalized || vet.district.toLowerCase() === normalized))
      .map((vet) => ({ ...vet }));
  }

  async createRequest(input) {
    return this.serialize(async () => {
      if (input.clientId) {
        const existing = this.state.requests.find((item) => item.clientId === input.clientId);
        if (existing) {
          if ((existing.userId || null) !== (input.userId || null)) {
            const error = new Error('clientId is already associated with another account');
            error.code = 'CLIENT_ID_CONFLICT';
            throw error;
          }
          return { request: { ...existing }, duplicate: true };
        }
      }

      const candidates = this.state.vets.filter(
        (vet) => vet.active && vet.district.toLowerCase() === input.district.toLowerCase(),
      );
      if (candidates.length === 0) return null;

      const load = new Map(candidates.map((vet) => [vet.id, 0]));
      for (const request of this.state.requests) {
        if (OPEN_STATUSES.includes(request.status) && load.has(request.assignedVetId)) {
          load.set(request.assignedVetId, load.get(request.assignedVetId) + 1);
        }
      }
      candidates.sort((left, right) => load.get(left.id) - load.get(right.id) || left.id - right.id);
      const vet = candidates[0];
      const request = {
        id: randomUUID(),
        clientId: input.clientId || null,
        userId: input.userId || null,
        farmerName: input.farmerName,
        phone: input.phone,
        district: vet.district,
        animalType: input.animalType,
        symptoms: input.symptoms,
        urgency: input.urgency,
        status: 'assigned',
        assignedVetId: vet.id,
        assignedVetName: vet.name,
        vetAdvice: null,
        receivedAt: new Date().toISOString(),
      };
      this.state.requests.push(request);
      await this.persist();
      return { request: { ...request }, duplicate: false };
    });
  }

  async listRequests(phone) {
    const matches = this.state.requests.filter((item) => !phone || item.phone === phone);
    return matches.map((item) => ({ ...item }));
  }

  async listUserRequests(userId) {
    return this.state.requests
      .filter((item) => item.userId === userId)
      .sort((left, right) => right.receivedAt.localeCompare(left.receivedAt))
      .map((item) => ({ ...item }));
  }

  async createUser(user) {
    return this.serialize(async () => {
      if (this.state.users.some((item) => item.email === user.email)) {
        const error = new Error('An account with this email already exists');
        error.code = 'EMAIL_EXISTS';
        throw error;
      }
      const { documentData, documentMime, ...userFields } = user;
      const created = {
        ...userFields,
        role: user.role || 'farmer',
        vetStatus: user.role === 'veterinarian' ? 'pending' : null,
        id: randomUUID(),
        createdAt: new Date().toISOString(),
      };
      this.state.users.push(created);
      if (user.role === 'veterinarian') {
        this.state.vetApplications.push({
          userId: created.id,
          status: 'pending',
          documentMime,
          documentData: Buffer.from(documentData, 'base64').toString('base64'),
          submittedAt: created.createdAt,
          reviewedAt: null,
          reviewedBy: null,
        });
      }
      await this.persist();
      return { ...created };
    });
  }

  async findUserByEmail(email) {
    const user = this.state.users.find((item) => item.email === email);
    if (!user) return null;
    const application = this.state.vetApplications.find((item) => item.userId === user.id);
    return { ...user, vetStatus: application?.status || null };
  }

  async listVetApplications() {
    return this.state.vetApplications
      .filter((application) => application.status === 'pending')
      .map((application) => {
        const user = this.state.users.find((item) => item.id === application.userId);
        return user ? {
          id: user.id,
          fullName: user.fullName,
          email: user.email,
          phone: user.phone,
          district: user.district,
          status: application.status,
          submittedAt: application.submittedAt,
        } : null;
      })
      .filter(Boolean);
  }

  async getVetApplicationDocument(userId) {
    const application = this.state.vetApplications.find(
      (item) => item.userId === userId && item.status === 'pending' && item.documentData,
    );
    if (!application) return null;
    return {
      mimeType: application.documentMime,
      data: Buffer.from(application.documentData, 'base64'),
    };
  }

  async reviewVetApplication(userId, adminId, status) {
    return this.serialize(async () => {
      const application = this.state.vetApplications.find(
        (item) => item.userId === userId && item.status === 'pending',
      );
      if (!application) return false;
      application.status = status;
      application.documentData = null;
      application.reviewedAt = new Date().toISOString();
      application.reviewedBy = adminId;
      await this.persist();
      return true;
    });
  }

  async createSession(tokenHash, userId, expiresAt) {
    return this.serialize(async () => {
      const expiry = new Date(expiresAt).toISOString();
      this.state.sessions = this.state.sessions.filter((session) => session.expiresAt > new Date().toISOString());
      this.state.sessions.push({ tokenHash, userId, expiresAt: expiry });
      await this.persist();
    });
  }

  async findSession(tokenHash) {
    const session = this.state.sessions.find(
      (item) => item.tokenHash === tokenHash && item.expiresAt > new Date().toISOString(),
    );
    if (!session) return null;
    const user = this.state.users.find((item) => item.id === session.userId);
    return user ? this.findUserByEmail(user.email) : null;
  }

  async deleteSession(tokenHash) {
    return this.serialize(async () => {
      const previousLength = this.state.sessions.length;
      this.state.sessions = this.state.sessions.filter((session) => session.tokenHash !== tokenHash);
      if (this.state.sessions.length !== previousLength) await this.persist();
    });
  }

  async updateRequest(id, update) {
    return this.serialize(async () => {
      const request = this.state.requests.find((item) => item.id === id);
      if (!request) return null;
      request.status = update.status;
      request.vetAdvice = update.vetAdvice || null;
      await this.persist();
      return { ...request };
    });
  }

  async stats() {
    const byStatus = {};
    for (const request of this.state.requests) {
      byStatus[request.status] = (byStatus[request.status] || 0) + 1;
    }
    return { total: this.state.requests.length, byStatus };
  }

  async ready() {
    return true;
  }

  async close() {}
}

function createFileStore(directory = process.env.DATA_DIR || path.join(process.cwd(), 'runtime-data')) {
  return new FileStore(directory);
}

function fromMysqlRow(row) {
  return {
    id: row.id,
    clientId: row.client_id,
    farmerName: row.farmer_name,
    phone: row.phone,
    userId: row.user_id || null,
    district: row.district,
    animalType: row.animal_type,
    symptoms: row.symptoms,
    urgency: row.urgency,
    status: row.status,
    assignedVetId: row.assigned_vet_id,
    assignedVetName: row.assigned_vet_name || null,
    vetAdvice: row.vet_advice,
    receivedAt: row.received_at,
  };
}

class MysqlStore {
  constructor(pool, databaseName) {
    this.pool = pool;
    this.kind = 'mysql';
    this.databaseName = databaseName;
  }

  async init() {
    const schema = await fs.readFile(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8');
    for (const statement of schema.split(/;\s*(?:\n|$)/).filter((item) => item.trim())) {
      await this.pool.query(statement);
    }
    const [roleColumns] = await this.pool.execute(
      `SELECT COUNT(*) AS count FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'users' AND column_name = 'account_role'`,
    );
    if (Number(roleColumns[0].count) === 0) {
      await this.pool.query(
        "ALTER TABLE users ADD COLUMN account_role ENUM('farmer', 'veterinarian', 'admin') NOT NULL DEFAULT 'farmer' AFTER password_hash",
      );
    }
    const [columns] = await this.pool.execute(
      `SELECT COUNT(*) AS count FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'requests' AND column_name = 'user_id'`,
    );
    if (Number(columns[0].count) === 0) {
      await this.pool.query(
        'ALTER TABLE requests ADD COLUMN user_id CHAR(36) NULL, ADD INDEX idx_requests_user_received (user_id, received_at)',
      );
      await this.pool.query(
        'ALTER TABLE requests ADD CONSTRAINT fk_requests_user FOREIGN KEY (user_id) REFERENCES users(id)',
      );
    }
    for (const vet of seedVets) {
      await this.pool.execute(
        'INSERT INTO vets (name, district, phone, active) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name)',
        [vet.name, vet.district, vet.phone, vet.active],
      );
    }
  }

  async listVets(district) {
    const [rows] = district
      ? await this.pool.execute('SELECT id, name, district, phone, active FROM vets WHERE active = 1 AND LOWER(district) = LOWER(?) ORDER BY id', [district])
      : await this.pool.query('SELECT id, name, district, phone, active FROM vets WHERE active = 1 ORDER BY id');
    return rows;
  }

  async createRequest(input) {
    const connection = await this.pool.getConnection();
    try {
      await connection.beginTransaction();
      if (input.clientId) {
        const [existing] = await connection.execute(
          `SELECT r.*, v.name AS assigned_vet_name FROM requests r
           LEFT JOIN vets v ON v.id = r.assigned_vet_id
           WHERE r.client_id = ? AND r.user_id <=> ? FOR UPDATE`,
          [input.clientId, input.userId || null],
        );
        if (existing.length) {
          await connection.commit();
          return { request: fromMysqlRow(existing[0]), duplicate: true };
        }
      }

      const [vets] = await connection.execute(
        `SELECT v.id, v.name, v.district, COUNT(r.id) AS open_cases
         FROM vets v
         LEFT JOIN requests r ON r.assigned_vet_id = v.id AND r.status IN ('assigned', 'in_progress')
         WHERE v.active = 1 AND LOWER(v.district) = LOWER(?)
         GROUP BY v.id, v.name, v.district
         ORDER BY open_cases, v.id
         FOR UPDATE`,
        [input.district],
      );
      if (vets.length === 0) {
        await connection.rollback();
        return null;
      }

      const vet = vets[0];
      const id = randomUUID();
      await connection.execute(
        `INSERT INTO requests
         (id, client_id, user_id, farmer_name, phone, district, animal_type, symptoms, urgency, status, assigned_vet_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'assigned', ?)`,
        [id, input.clientId || null, input.userId || null, input.farmerName, input.phone, vet.district, input.animalType, input.symptoms, input.urgency, vet.id],
      );
      await connection.commit();
      return {
        request: {
          id, clientId: input.clientId || null, userId: input.userId || null, farmerName: input.farmerName, phone: input.phone,
          district: vet.district, animalType: input.animalType, symptoms: input.symptoms,
          urgency: input.urgency, status: 'assigned', assignedVetId: vet.id,
          assignedVetName: vet.name, vetAdvice: null, receivedAt: new Date().toISOString(),
        },
        duplicate: false,
      };
    } catch (error) {
      await connection.rollback();
      if (error.code === 'ER_DUP_ENTRY' && input.clientId) {
        const [existing] = await this.pool.execute(
          `SELECT r.*, v.name AS assigned_vet_name FROM requests r
           LEFT JOIN vets v ON v.id = r.assigned_vet_id
           WHERE r.client_id = ? AND r.user_id <=> ?`,
          [input.clientId, input.userId || null],
        );
        if (existing.length) return { request: fromMysqlRow(existing[0]), duplicate: true };
        if (error.code === 'ER_DUP_ENTRY') {
          const conflict = new Error('clientId is already associated with another account');
          conflict.code = 'CLIENT_ID_CONFLICT';
          throw conflict;
        }
      }
      throw error;
    } finally {
      connection.release();
    }
  }

  async listRequests(phone) {
    const [rows] = phone
      ? await this.pool.execute(
        `SELECT r.*, v.name AS assigned_vet_name FROM requests r
         LEFT JOIN vets v ON v.id = r.assigned_vet_id WHERE r.phone = ? ORDER BY r.received_at DESC`,
        [phone],
      )
      : await this.pool.query(
        `SELECT r.*, v.name AS assigned_vet_name FROM requests r
         LEFT JOIN vets v ON v.id = r.assigned_vet_id ORDER BY r.received_at DESC`,
      );
    return rows.map(fromMysqlRow);
  }

  async listUserRequests(userId) {
    const [rows] = await this.pool.execute(
      `SELECT r.*, v.name AS assigned_vet_name FROM requests r
       LEFT JOIN vets v ON v.id = r.assigned_vet_id
       WHERE r.user_id = ? ORDER BY r.received_at DESC`,
      [userId],
    );
    return rows.map(fromMysqlRow);
  }

  async createUser(user) {
    const id = randomUUID();
    const role = user.role || 'farmer';
    const connection = await this.pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute(
        `INSERT INTO users (id, full_name, email, phone, district, password_hash, account_role)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [id, user.fullName, user.email, user.phone, user.district, user.passwordHash, role],
      );
      if (role === 'veterinarian') {
        await connection.execute(
          `INSERT INTO vet_applications (user_id, document_mime, document_data)
           VALUES (?, ?, ?)`,
          [id, user.documentMime, Buffer.from(user.documentData, 'base64')],
        );
      }
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      if (error.code === 'ER_DUP_ENTRY') {
        const duplicate = new Error('An account with this email already exists');
        duplicate.code = 'EMAIL_EXISTS';
        throw duplicate;
      }
      throw error;
    } finally {
      connection.release();
    }
    return this.findUserByEmail(user.email);
  }

  async findUserByEmail(email) {
    const [rows] = await this.pool.execute(
      `SELECT u.id, u.full_name AS fullName, u.email, u.phone, u.district,
              u.password_hash AS passwordHash, u.account_role AS role, va.status AS vetStatus,
              u.created_at AS createdAt
       FROM users u LEFT JOIN vet_applications va ON va.user_id = u.id
       WHERE u.email = ?`,
      [email],
    );
    return rows[0] || null;
  }

  async listVetApplications() {
    const [rows] = await this.pool.execute(
      `SELECT u.id, u.full_name AS fullName, u.email, u.phone, u.district,
              va.status, va.submitted_at AS submittedAt
       FROM vet_applications va JOIN users u ON u.id = va.user_id
       WHERE va.status = 'pending' ORDER BY va.submitted_at`,
    );
    return rows;
  }

  async getVetApplicationDocument(userId) {
    const [rows] = await this.pool.execute(
      `SELECT document_mime AS mimeType, document_data AS data
       FROM vet_applications WHERE user_id = ? AND status = 'pending' AND document_data IS NOT NULL`,
      [userId],
    );
    return rows[0] || null;
  }

  async reviewVetApplication(userId, adminId, status) {
    const [result] = await this.pool.execute(
      `UPDATE vet_applications
       SET status = ?, document_data = NULL, reviewed_at = CURRENT_TIMESTAMP, reviewed_by = ?
       WHERE user_id = ? AND status = 'pending' AND document_data IS NOT NULL`,
      [status, adminId, userId],
    );
    return result.affectedRows === 1;
  }

  async createSession(tokenHash, userId, expiresAt) {
    await this.pool.execute(
      `INSERT INTO user_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)`,
      [tokenHash, userId, new Date(expiresAt)],
    );
    await this.pool.execute('DELETE FROM user_sessions WHERE expires_at <= CURRENT_TIMESTAMP(3)');
  }

  async findSession(tokenHash) {
    const [rows] = await this.pool.execute(
      `SELECT u.id, u.full_name AS fullName, u.email, u.phone, u.district,
              u.account_role AS role, va.status AS vetStatus, u.created_at AS createdAt
       FROM user_sessions s JOIN users u ON u.id = s.user_id
       LEFT JOIN vet_applications va ON va.user_id = u.id
       WHERE s.token_hash = ? AND s.expires_at > CURRENT_TIMESTAMP(3)`,
      [tokenHash],
    );
    return rows[0] || null;
  }

  async deleteSession(tokenHash) {
    await this.pool.execute('DELETE FROM user_sessions WHERE token_hash = ?', [tokenHash]);
  }

  async updateRequest(id, update) {
    const [result] = await this.pool.execute(
      'UPDATE requests SET status = ?, vet_advice = ? WHERE id = ?',
      [update.status, update.vetAdvice || null, id],
    );
    if (result.affectedRows === 0) return null;
    const [rows] = await this.pool.execute(
      `SELECT r.*, v.name AS assigned_vet_name FROM requests r
       LEFT JOIN vets v ON v.id = r.assigned_vet_id WHERE r.id = ?`,
      [id],
    );
    return fromMysqlRow(rows[0]);
  }

  async stats() {
    const [rows] = await this.pool.query('SELECT status, COUNT(*) AS count FROM requests GROUP BY status');
    const byStatus = Object.fromEntries(rows.map((row) => [row.status, Number(row.count)]));
    return { total: Object.values(byStatus).reduce((sum, value) => sum + value, 0), byStatus };
  }

  async ready() {
    await this.pool.query('SELECT 1');
    return true;
  }

  async resetForTests() {
    if (!/_test$/i.test(this.databaseName)) throw new Error('Refusing to reset a database not suffixed with _test');
    await this.pool.query('DELETE FROM requests');
    await this.pool.query('DELETE FROM vet_applications');
    await this.pool.query('DELETE FROM user_sessions');
    await this.pool.query('DELETE FROM users');
  }

  async close() {
    await this.pool.end();
  }
}

function createMysqlStore(connectionString) {
  if (!connectionString) throw new Error('DATABASE_URL is required for the MySQL store');
  const mysql = require('mysql2/promise');
  const parsed = new URL(connectionString);
  const tlsOptions = process.env.DB_CA_PATH
    ? { ca: require('node:fs').readFileSync(process.env.DB_CA_PATH), rejectUnauthorized: true, minVersion: 'TLSv1.2' }
    : undefined;
  const pool = mysql.createPool({
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 3306,
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    database: decodeURIComponent(parsed.pathname.slice(1)),
    connectionLimit: Number(process.env.DB_POOL_SIZE || 5),
    waitForConnections: true,
    queueLimit: 20,
    ssl: tlsOptions,
    allowPublicKeyRetrieval: process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL === 'true'
      && ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname),
  });
  return new MysqlStore(pool, decodeURIComponent(parsed.pathname.slice(1)));
}

module.exports = { createFileStore, createMysqlStore };
