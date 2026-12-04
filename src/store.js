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
        if (existing) return { request: { ...existing }, duplicate: true };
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
           LEFT JOIN vets v ON v.id = r.assigned_vet_id WHERE r.client_id = ? FOR UPDATE`,
          [input.clientId],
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
         (id, client_id, farmer_name, phone, district, animal_type, symptoms, urgency, status, assigned_vet_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'assigned', ?)`,
        [id, input.clientId || null, input.farmerName, input.phone, vet.district, input.animalType, input.symptoms, input.urgency, vet.id],
      );
      await connection.commit();
      return {
        request: {
          id, clientId: input.clientId || null, farmerName: input.farmerName, phone: input.phone,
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
           LEFT JOIN vets v ON v.id = r.assigned_vet_id WHERE r.client_id = ?`,
          [input.clientId],
        );
        if (existing.length) return { request: fromMysqlRow(existing[0]), duplicate: true };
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
    await this.pool.query('TRUNCATE TABLE requests');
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
  });
  return new MysqlStore(pool, decodeURIComponent(parsed.pathname.slice(1)));
}

module.exports = { createFileStore, createMysqlStore };
