const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const nodemailer = require('nodemailer');
const {
  createExternalPool,
  createManagedPool,
  createTableSql,
  decryptCredentials,
  encryptCredentials,
  exportSql,
  importSql,
  parseSqlExport,
  quoteIdentifier,
  validIdentifier,
  validateColumns,
  validateRow,
  hostedMySqlConnectionOptions,
} = require('./workspace-database');

const root = __dirname;
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const { createPool, initializeSchema } = require('./database');
let db;
const port = Number(process.env.PORT || 3000);
const sessions = new Map();
const otpSentAtByEmail = new Map();
const passwordResetSentAtByEmail = new Map();
const otpLifetimeMs = 10 * 60 * 1000;
const otpResendDelayMs = 60 * 1000;
const mimeTypes = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon' };

const json = (res, status, value, headers = {}) => {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(body);
};
const empty = (res) => { res.writeHead(204, { 'cache-control': 'no-store' }); res.end(); };
const publicUser = (user) => ({ id: user.id, name: user.name, email: user.email, workspace: user.workspace });
const projectView = (project) => ({ ...project, content: JSON.parse(project.content_json || '{}'), content_json: undefined });
const slugify = (value) => String(value || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'site';
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const textField = (value, max) => String(value ?? '').trim().slice(0, max);
const validProjectTypes = new Set(['Marketing website', 'Online store', 'Booking platform', 'Client portal']);
const validDatabaseTypes = new Set(['PostgreSQL', 'MySQL', 'MongoDB', 'Supabase']);
const validEnvironments = new Set(['Production', 'Staging', 'Development']);
const validFormTypes = new Set(['contact', 'form', 'register', 'login']);

function validateProjectInput(body) {
  const name = textField(body.name, 100);
  const client = textField(body.client, 80);
  const type = textField(body.type, 40);
  const brief = textField(body.brief, 2000);
  if (name.length < 2 || client.length < 2 || !validProjectTypes.has(type)) return { error: 'Project name and client must be at least 2 characters, with a supported project type.' };
  return { name, client, type, brief };
}

function validateContent(content) {
  if (content === undefined) return null;
  if (!content || typeof content !== 'object' || Array.isArray(content)) return { error: 'Website content must be an object.' };
  if (JSON.stringify(content).length > 1500000) return { error: 'Website content is too large.' };
  if (content.builderPages !== undefined && (!Array.isArray(content.builderPages) || content.builderPages.length < 1 || content.builderPages.length > 20 || content.builderPages.some((page) => !page || typeof page.name !== 'string' || !page.name.trim() || !Array.isArray(page.sections) || page.sections.length > 100))) return { error: 'Website pages or sections are invalid.' };
  if (content.builderSections !== undefined && (!Array.isArray(content.builderSections) || content.builderSections.length > 100)) return { error: 'Website pages or sections are invalid.' };
  return null;
}

function contentHasSections(content) {
  return Boolean(
    content &&
    (
      (Array.isArray(content.builderPages) && content.builderPages.some((page) => Array.isArray(page?.sections) && page.sections.length > 0)) ||
      (Array.isArray(content.builderSections) && content.builderSections.length > 0)
    )
  );
}

const parseCookies = (header = '') => Object.fromEntries(header.split(';').map((part) => part.trim().split('=').map(decodeURIComponent)).filter((part) => part.length === 2));
const hashPassword = (password, salt = crypto.randomBytes(16).toString('hex')) => `${salt}:${crypto.scryptSync(String(password), salt, 64).toString('hex')}`;
const verifyPassword = (password, stored) => {
  const [salt, expected] = String(stored || '').split(':');
  if (!salt || !expected) return false;
  const actual = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
};
const newToken = () => crypto.randomBytes(32).toString('hex');

function sessionFor(req, res) {
  const cookies = parseCookies(req.headers.cookie);
  let token = cookies.cortex_session;
  let current = token && sessions.get(token);
  if (!current) {
    token = newToken();
    current = { csrf: newToken(), userId: null };
    sessions.set(token, current);
    res.setHeader('Set-Cookie', `cortex_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800`);
  }
  return current;
}

async function logActivity(userId, projectId, action, detail, executor = db) {
  await executor.execute('INSERT INTO activity_logs (user_id, project_id, action, detail) VALUES (?, ?, ?, ?)', [userId, projectId || null, action, detail || '']);
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 2_000_000) throw new Error('Payload too large');
  }
  return raw ? { name: null, client: null, type: null, ...JSON.parse(raw) } : { name: null, client: null, type: null };
}

function requireUser(session, res) {
  if (!session.userId) {
    json(res, 401, { error: 'Authentication required.' });
    return false;
  }
  return true;
}

function requireCsrf(req, session, res) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;
  if (req.headers['x-csrf-token'] !== session.csrf) {
    json(res, 403, { error: 'Invalid CSRF token.' });
    return false;
  }
  return true;
}

async function ownedProject(id, userId, executor = db) {
  const [rows] = await executor.execute('SELECT * FROM projects WHERE id = ? AND user_id = ?', [Number(id), userId]);
  return rows[0];
}

async function ownedWorkspaceDatabase(id, userId, executor) {
  const [rows] = await executor.execute('SELECT * FROM website_databases WHERE id = ? AND user_id = ?', [Number(id), userId]);
  return rows[0];
}

function workspaceDatabasePool(databaseRecord, database = databaseRecord.schema_name) {
  const credentials = decryptCredentials(databaseRecord.credentials_encrypted);
  if (databaseRecord.source === 'managed') return createManagedPool(database, credentials);
  if (databaseRecord.source === 'external') return createExternalPool(credentials, database);
  throw new Error('Unsupported database connection type.');
}

async function ownedWorkspaceTable(id, userId, executor) {
  const [rows] = await executor.execute(
    'SELECT t.*, d.user_id, d.source, d.host, d.port, d.schema_name, d.username, d.credentials_encrypted FROM website_database_tables t JOIN website_databases d ON d.id = t.database_id WHERE t.id = ? AND d.user_id = ?',
    [Number(id), userId]
  );
  return rows[0];
}

function validUserDatabaseName(value) {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(value);
}

const userColumnTypes = new Set(['TEXT', 'NUMBER', 'BOOLEAN', 'DATE', 'IMAGE_URL']);

function parseUserRowData(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function validateUserRow(row, columns) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return { error: 'Row data must be a JSON object.' };
  const allowed = new Set(columns.map((column) => column.column_name));
  if (Object.keys(row).some((key) => !allowed.has(key))) return { error: 'Row data contains an unknown column.' };
  const values = {};
  for (const column of columns) {
    const raw = row[column.column_name];
    if (raw === undefined || raw === null || raw === '') {
      if (column.is_required) return { error: `${column.column_name} is required.` };
      values[column.column_name] = null;
      continue;
    }
    if (column.data_type === 'TEXT') {
      values[column.column_name] = typeof raw === 'string' ? raw : String(raw);
    } else if (column.data_type === 'NUMBER') {
      if (!Number.isFinite(Number(raw))) return { error: `${column.column_name} must be a number.` };
      values[column.column_name] = Number(raw);
    } else if (column.data_type === 'BOOLEAN') {
      if (![true, false, 1, 0, '1', '0', 'true', 'false'].includes(raw)) return { error: `${column.column_name} must be true or false.` };
      values[column.column_name] = raw === true || raw === 1 || raw === '1' || raw === 'true';
    } else if (column.data_type === 'DATE') {
      if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(Date.parse(`${raw}T00:00:00Z`))) {
        return { error: `${column.column_name} must be a valid YYYY-MM-DD date.` };
      }
      values[column.column_name] = raw;
    } else if (column.data_type === 'IMAGE_URL') {
      try {
        const url = new URL(String(raw));
        if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
        values[column.column_name] = url.toString();
      } catch {
        return { error: `${column.column_name} must be a valid HTTP or HTTPS image URL.` };
      }
    }
  }
  return { values };
}

function validateImportedRows(rows, columns) {
  if (!Array.isArray(rows) || rows.length > 5000) return { error: 'Import must contain no more than 5,000 rows.' };
  const result = [];
  for (const row of rows) {
    const data = Object.fromEntries(Object.entries(row || {}).filter(([key]) => key !== 'id'));
    const validated = validateRow(data, columns);
    if (validated.error) return validated;
    const id = row?.id === undefined ? null : Number(row.id);
    if (id !== null && (!Number.isSafeInteger(id) || id < 1)) return { error: 'Imported row IDs must be positive whole numbers.' };
    result.push({ id, values: validated.values });
  }
  return { rows: result };
}

async function api(req, res, session, pathname, database = db) {
  const db = database;
  if (pathname === '/api/csrf' && req.method === 'GET') return json(res, 200, { csrfToken: session.csrf });
  if (!requireCsrf(req, session, res)) return;

  const siteTablesMatch = pathname.match(/^\/api\/sites\/(\d+)\/tables$/);
  if (siteTablesMatch && ['GET', 'POST'].includes(req.method)) {
    if (!requireUser(session, res)) return;
    const site = await ownedProject(siteTablesMatch[1], session.userId, db);
    if (!site) return json(res, 404, { error: 'Site not found.' });
    if (req.method === 'GET') {
      const [tables] = await db.execute(
        'SELECT id, site_id, table_name, created_at FROM user_tables WHERE site_id = ? ORDER BY table_name',
        [site.id]
      );
      const result = [];
      for (const table of tables) {
        const [columns] = await db.execute(
          'SELECT id, table_id, column_name, data_type, is_required, sort_order FROM user_columns WHERE table_id = ? ORDER BY sort_order, id',
          [table.id]
        );
        result.push({ ...table, columns });
      }
      return json(res, 200, { tables: result });
    }

    const body = await readBody(req);
    const tableName = String(body.table_name || '').trim();
    if (!validUserDatabaseName(tableName)) return json(res, 422, { error: 'Table name must start with a letter and contain only letters, numbers, and underscores.' });
    const initialColumns = body.columns === undefined ? [] : body.columns;
    if (!Array.isArray(initialColumns) || initialColumns.length > 50) return json(res, 422, { error: 'Columns must be an array with no more than 50 items.' });

    const normalizedColumns = [];
    const names = new Set();
    for (let index = 0; index < initialColumns.length; index += 1) {
      const column = initialColumns[index];
      const columnName = String(column?.column_name || '').trim();
      const dataType = String(column?.data_type || '').toUpperCase();
      if (!validUserDatabaseName(columnName) || names.has(columnName.toLowerCase()) || !userColumnTypes.has(dataType)) {
        return json(res, 422, { error: 'Each column needs a unique valid name and a supported data type.' });
      }
      names.add(columnName.toLowerCase());
      normalizedColumns.push({
        column_name: columnName,
        data_type: dataType,
        is_required: column?.is_required === true,
        sort_order: Number.isInteger(column?.sort_order) ? column.sort_order : index,
      });
    }

    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();
      const [tableResult] = await connection.execute(
        'INSERT INTO user_tables (site_id, table_name) VALUES (?, ?)',
        [site.id, tableName]
      );
      for (const column of normalizedColumns) {
        await connection.execute(
          'INSERT INTO user_columns (table_id, column_name, data_type, is_required, sort_order) VALUES (?, ?, ?, ?, ?)',
          [tableResult.insertId, column.column_name, column.data_type, column.is_required, column.sort_order]
        );
      }
      await connection.commit();
      const [tableRows] = await db.execute('SELECT id, site_id, table_name, created_at FROM user_tables WHERE id = ?', [tableResult.insertId]);
      const [columns] = await db.execute(
        'SELECT id, table_id, column_name, data_type, is_required, sort_order FROM user_columns WHERE table_id = ? ORDER BY sort_order, id',
        [tableResult.insertId]
      );
      return json(res, 201, { table: { ...tableRows[0], columns } });
    } catch (error) {
      await connection.rollback();
      if (error?.code === 'ER_DUP_ENTRY') return json(res, 409, { error: 'A table with that name already exists for this site.' });
      return json(res, 500, { error: 'Could not create the table.' });
    } finally {
      connection.release();
    }
  }

  const siteTableDeleteMatch = pathname.match(/^\/api\/sites\/(\d+)\/tables\/(\d+)$/);
  if (siteTableDeleteMatch && req.method === 'DELETE') {
    if (!requireUser(session, res)) return;
    const site = await ownedProject(siteTableDeleteMatch[1], session.userId, db);
    if (!site) return json(res, 404, { error: 'Site not found.' });
    const [tables] = await db.execute('SELECT id FROM user_tables WHERE id = ? AND site_id = ?', [Number(siteTableDeleteMatch[2]), site.id]);
    if (!tables[0]) return json(res, 404, { error: 'Table not found.' });
    await db.execute('DELETE FROM user_tables WHERE id = ? AND site_id = ?', [tables[0].id, site.id]);
    return empty(res);
  }

  const siteColumnsMatch = pathname.match(/^\/api\/sites\/(\d+)\/tables\/(\d+)\/columns$/);
  if (siteColumnsMatch && req.method === 'POST') {
    if (!requireUser(session, res)) return;
    const site = await ownedProject(siteColumnsMatch[1], session.userId, db);
    if (!site) return json(res, 404, { error: 'Site not found.' });
    const [tables] = await db.execute('SELECT id FROM user_tables WHERE id = ? AND site_id = ?', [Number(siteColumnsMatch[2]), site.id]);
    if (!tables[0]) return json(res, 404, { error: 'Table not found.' });
    const body = await readBody(req);
    const columnName = String(body.column_name || '').trim();
    const dataType = String(body.data_type || '').toUpperCase();
    if (!validUserDatabaseName(columnName) || !userColumnTypes.has(dataType)) {
      return json(res, 422, { error: 'Enter a valid column name and supported data type.' });
    }
    const [existing] = await db.execute(
      'SELECT id FROM user_columns WHERE table_id = ? AND LOWER(column_name) = LOWER(?)',
      [tables[0].id, columnName]
    );
    if (existing[0]) return json(res, 409, { error: 'A column with that name already exists.' });
    const [sortRows] = await db.execute('SELECT COALESCE(MAX(sort_order), -1) + 1 AS sort_order FROM user_columns WHERE table_id = ?', [tables[0].id]);
    const [result] = await db.execute(
      'INSERT INTO user_columns (table_id, column_name, data_type, is_required, sort_order) VALUES (?, ?, ?, ?, ?)',
      [tables[0].id, columnName, dataType, body.is_required === true, Number(sortRows[0]?.sort_order || 0)]
    );
    const [columns] = await db.execute(
      'SELECT id, table_id, column_name, data_type, is_required, sort_order FROM user_columns WHERE id = ?',
      [result.insertId]
    );
    return json(res, 201, { column: columns[0] });
  }

  const siteColumnDeleteMatch = pathname.match(/^\/api\/sites\/(\d+)\/tables\/(\d+)\/columns\/(\d+)$/);
  if (siteColumnDeleteMatch && req.method === 'DELETE') {
    if (!requireUser(session, res)) return;
    const site = await ownedProject(siteColumnDeleteMatch[1], session.userId, db);
    if (!site) return json(res, 404, { error: 'Site not found.' });
    const [tables] = await db.execute('SELECT id FROM user_tables WHERE id = ? AND site_id = ?', [Number(siteColumnDeleteMatch[2]), site.id]);
    if (!tables[0]) return json(res, 404, { error: 'Table not found.' });
    const [columns] = await db.execute(
      'SELECT id, column_name FROM user_columns WHERE id = ? AND table_id = ?',
      [Number(siteColumnDeleteMatch[3]), tables[0].id]
    );
    if (!columns[0]) return json(res, 404, { error: 'Column not found.' });
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute(
        'UPDATE user_rows SET row_data = JSON_REMOVE(row_data, ?) , updated_at = CURRENT_TIMESTAMP WHERE table_id = ?',
        [`$.${columns[0].column_name}`, tables[0].id]
      );
      await connection.execute('DELETE FROM user_columns WHERE id = ? AND table_id = ?', [columns[0].id, tables[0].id]);
      await connection.commit();
      return empty(res);
    } catch (error) {
      await connection.rollback();
      return json(res, 500, { error: 'Could not delete the column.' });
    } finally {
      connection.release();
    }
  }

  const siteRowsMatch = pathname.match(/^\/api\/sites\/(\d+)\/tables\/(\d+)\/rows$/);
  if (siteRowsMatch && ['GET', 'POST'].includes(req.method)) {
    if (!requireUser(session, res)) return;
    const site = await ownedProject(siteRowsMatch[1], session.userId, db);
    if (!site) return json(res, 404, { error: 'Site not found.' });
    const [tables] = await db.execute('SELECT id FROM user_tables WHERE id = ? AND site_id = ?', [Number(siteRowsMatch[2]), site.id]);
    if (!tables[0]) return json(res, 404, { error: 'Table not found.' });
    if (req.method === 'GET') {
      const url = new URL(req.url, 'http://localhost');
      const page = Math.max(1, Number(url.searchParams.get('page') || 1));
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 25)));
      const offset = (page - 1) * limit;
      const [[countRow]] = await db.execute('SELECT COUNT(*) AS total FROM user_rows WHERE table_id = ?', [tables[0].id]);
      const [rows] = await db.execute(
        'SELECT id, row_data, created_at, updated_at FROM user_rows WHERE table_id = ? ORDER BY id DESC LIMIT ? OFFSET ?',
        [tables[0].id, limit, offset]
      );
      return json(res, 200, {
        page,
        limit,
        total: Number(countRow.total),
        rows: rows.map((row) => ({ ...row, row_data: parseUserRowData(row.row_data) })),
      });
    }
    const [columns] = await db.execute(
      'SELECT column_name, data_type, is_required, sort_order FROM user_columns WHERE table_id = ? ORDER BY sort_order, id',
      [tables[0].id]
    );
    const body = await readBody(req);
    const input = body.row_data && typeof body.row_data === 'object' ? body.row_data : body.values && typeof body.values === 'object' ? body.values : body;
    const validated = validateUserRow(input, columns);
    if (validated.error) return json(res, 422, { error: validated.error });
    const [result] = await db.execute(
      'INSERT INTO user_rows (table_id, row_data) VALUES (?, ?)',
      [tables[0].id, JSON.stringify(validated.values)]
    );
    const [rows] = await db.execute(
      'SELECT id, row_data, created_at, updated_at FROM user_rows WHERE id = ?',
      [result.insertId]
    );
    return json(res, 201, { row: { ...rows[0], row_data: parseUserRowData(rows[0].row_data) } });
  }

  const siteRowMatch = pathname.match(/^\/api\/sites\/(\d+)\/tables\/(\d+)\/rows\/(\d+)$/);
  if (siteRowMatch && ['PUT', 'DELETE'].includes(req.method)) {
    if (!requireUser(session, res)) return;
    const site = await ownedProject(siteRowMatch[1], session.userId, db);
    if (!site) return json(res, 404, { error: 'Site not found.' });
    const [tables] = await db.execute('SELECT id FROM user_tables WHERE id = ? AND site_id = ?', [Number(siteRowMatch[2]), site.id]);
    if (!tables[0]) return json(res, 404, { error: 'Table not found.' });
    const [rows] = await db.execute(
      'SELECT id, row_data FROM user_rows WHERE id = ? AND table_id = ?',
      [Number(siteRowMatch[3]), tables[0].id]
    );
    if (!rows[0]) return json(res, 404, { error: 'Row not found.' });
    if (req.method === 'DELETE') {
      await db.execute('DELETE FROM user_rows WHERE id = ? AND table_id = ?', [rows[0].id, tables[0].id]);
      return empty(res);
    }
    const [columns] = await db.execute(
      'SELECT column_name, data_type, is_required, sort_order FROM user_columns WHERE table_id = ? ORDER BY sort_order, id',
      [tables[0].id]
    );
    const body = await readBody(req);
    const input = body.row_data && typeof body.row_data === 'object' ? body.row_data : body.values && typeof body.values === 'object' ? body.values : body;
    const merged = { ...parseUserRowData(rows[0].row_data), ...input };
    const validated = validateUserRow(merged, columns);
    if (validated.error) return json(res, 422, { error: validated.error });
    await db.execute(
      'UPDATE user_rows SET row_data = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND table_id = ?',
      [JSON.stringify(validated.values), rows[0].id, tables[0].id]
    );
    const [updated] = await db.execute(
      'SELECT id, row_data, created_at, updated_at FROM user_rows WHERE id = ?',
      [rows[0].id]
    );
    return json(res, 200, { row: { ...updated[0], row_data: parseUserRowData(updated[0].row_data) } });
  }

  if (pathname === '/api/me' && req.method === 'GET') {
    const [rows] = session.userId ? await db.execute('SELECT * FROM users WHERE id = ?', [session.userId]) : [[]];
    return json(res, 200, { user: rows[0] ? publicUser(rows[0]) : null });
  }

  if (pathname === '/api/auth/otp/send' && req.method === 'POST') {
    const body = await readBody(req);
    const name = textField(body.name, 80);
    const email = textField(body.email, 254).toLowerCase();
    const workspace = textField(body.workspace, 80);
    const projectName = textField(body.projectName, 100);
    const projectType = String(body.projectType || '');
    const password = String(body.password || '');
    if (name.length < 2 || !emailPattern.test(email) || workspace.length < 2 || projectName.length < 2 || !validProjectTypes.has(projectType) || password.length < 8 || password !== String(body.confirmPassword || '')) return json(res, 422, { error: 'Enter valid details and matching passwords (8 characters minimum).' });
    const smtpHost = process.env.SMTP_HOST;
    const smtpUser = process.env.SMTP_USER;
    const smtpPassword = process.env.SMTP_PASSWORD;
    const smtpFrom = process.env.SMTP_FROM || smtpUser;
    if (!smtpHost || !smtpFrom || (smtpUser && !smtpPassword)) return json(res, 503, { error: 'Email verification is not configured. Set the SMTP settings on the server.' });

    const now = Date.now();
    for (const [sentEmail, sentAt] of otpSentAtByEmail) if (now - sentAt >= otpResendDelayMs) otpSentAtByEmail.delete(sentEmail);
    if (now - (otpSentAtByEmail.get(email) || 0) < otpResendDelayMs) return json(res, 429, { error: 'Wait a minute before requesting another verification code.' });
    const [existingUsers] = await db.execute('SELECT id FROM users WHERE email = ?', [email]);
    if (existingUsers[0]) return json(res, 409, { error: 'An account with that email already exists.' });

    const code = String(crypto.randomInt(100000, 1000000));
    const salt = crypto.randomBytes(16).toString('hex');
    const transport = nodemailer.createTransport({
      host: smtpHost,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === 'true',
      ...(smtpUser ? { auth: { user: smtpUser, pass: smtpPassword } } : {}),
    });
    try {
      await transport.sendMail({
        from: smtpFrom,
        to: email,
        subject: 'Your CortexWeb verification code',
        text: `Your CortexWeb verification code is ${code}. It expires in 10 minutes.`,
        html: `<p>Your CortexWeb verification code is <strong>${code}</strong>.</p><p>It expires in 10 minutes.</p>`,
      });
    } catch (error) {
      console.error(`Could not send verification email: ${error.message}`);
      return json(res, 503, { error: 'Could not send the verification email. Check the SMTP settings and try again.' });
    }
    session.pendingRegistration = {
      user: { name, email, workspace, projectName, projectType, brief: textField(body.brief, 2000), passwordHash: hashPassword(password) },
      codeHash: crypto.createHash('sha256').update(`${salt}:${code}`).digest('hex'),
      salt,
      expiresAt: Date.now() + otpLifetimeMs,
      attempts: 0,
    };
    otpSentAtByEmail.set(email, Date.now());
    return json(res, 200, { message: 'Verification code sent.' });
  }

  if (pathname === '/api/auth/otp/verify' && req.method === 'POST') {
    const body = await readBody(req);
    const pending = session.pendingRegistration;
    if (!pending || pending.expiresAt <= Date.now()) {
      delete session.pendingRegistration;
      return json(res, 400, { error: 'Your verification code expired. Request a new one.' });
    }
    if (pending.attempts >= 5) {
      delete session.pendingRegistration;
      return json(res, 429, { error: 'Too many incorrect codes. Request a new verification code.' });
    }
    const code = String(body.code || '').trim();
    const submittedHash = crypto.createHash('sha256').update(`${pending.salt}:${code}`).digest();
    const expectedHash = Buffer.from(pending.codeHash, 'hex');
    if (!/^\d{6}$/.test(code) || !crypto.timingSafeEqual(submittedHash, expectedHash)) {
      pending.attempts += 1;
      return json(res, 422, { error: 'That verification code is incorrect.' });
    }

    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();
      const { name, email, workspace, projectName, projectType, brief, passwordHash } = pending.user;
      const [userResult] = await connection.execute('INSERT INTO users (name, email, password_hash, workspace) VALUES (?, ?, ?, ?)', [name, email, passwordHash, workspace]);
      const userId = Number(userResult.insertId);
      const [projectResult] = await connection.execute(
  'INSERT INTO projects (user_id, name, client, type, brief, content_json) VALUES (?, ?, ?, ?, ?, ?)',
  [userId, projectName, name, projectType, brief, '{}']
);
      await logActivity(userId, Number(projectResult.insertId), 'Project created', `${projectName} · workspace created`, connection);
      await connection.commit();
      session.userId = userId;
      delete session.pendingRegistration;
      const [users] = await db.execute('SELECT * FROM users WHERE id = ?', [userId]);
      return json(res, 201, { user: publicUser(users[0]), projectId: Number(projectResult.insertId) });
    } catch (error) {
      await connection.rollback();
      const duplicate = error.code === 'ER_DUP_ENTRY';
      if (duplicate) delete session.pendingRegistration;
    console.error('Account creation error:', error);
return json(res, duplicate ? 409 : 500, { error: duplicate ? 'An account with that email already exists.' : 'Could not create the account.' });
    } finally {
      connection.release();
    }
  }

  if (pathname === '/api/auth/login' && req.method === 'POST') {
    const body = await readBody(req);
    const email = String(body.email || '').trim().toLowerCase();
    if (!emailPattern.test(email) || !body.password) return json(res, 422, { error: 'Enter a valid email and password.' });
    const [rows] = await db.execute('SELECT * FROM users WHERE email = ?', [email]);
    const user = rows[0];
    if (!user || !verifyPassword(body.password, user.password_hash)) return json(res, 401, { error: 'Email or password is incorrect.' });
    session.userId = Number(user.id);
    return json(res, 200, { user: publicUser(user) });
  }

  if (pathname === '/api/auth/password' && req.method === 'POST') {
    if (!requireUser(session, res)) return;
    const body = await readBody(req);
    const currentPassword = String(body.currentPassword || '');
    const newPassword = String(body.newPassword || '');
    if (!currentPassword || newPassword.length < 8 || newPassword.length > 128 || newPassword !== String(body.confirmPassword || '')) {
      return json(res, 422, { error: 'Enter your current password and matching new passwords (8–128 characters).' });
    }

    const [users] = await db.execute('SELECT id, password_hash FROM users WHERE id = ?', [session.userId]);
    const user = users[0];
    if (!user) {
      session.userId = null;
      return json(res, 401, { error: 'Your session has expired. Log in again.' });
    }
    if (!verifyPassword(currentPassword, user.password_hash)) return json(res, 401, { error: 'Your current password is incorrect.' });

    await db.execute('UPDATE users SET password_hash = ? WHERE id = ?', [hashPassword(newPassword), user.id]);
    for (const otherSession of sessions.values()) {
      if (otherSession !== session && otherSession.userId === Number(user.id)) otherSession.userId = null;
    }
    return json(res, 200, { message: 'Password changed successfully.' });
  }

  if (pathname === '/api/auth/password-reset/send' && req.method === 'POST') {
    const body = await readBody(req);
    const email = textField(body.email, 254).toLowerCase();
    if (!emailPattern.test(email)) return json(res, 422, { error: 'Enter a valid email address.' });

    const smtpHost = process.env.SMTP_HOST;
    const smtpUser = process.env.SMTP_USER;
    const smtpPassword = process.env.SMTP_PASSWORD;
    const smtpFrom = process.env.SMTP_FROM || smtpUser;
    if (!smtpHost || !smtpFrom || (smtpUser && !smtpPassword)) {
      return json(res, 503, { error: 'Password recovery is not configured. Set the SMTP settings on the server.' });
    }

    const now = Date.now();
    for (const [sentEmail, sentAt] of passwordResetSentAtByEmail) {
      if (now - sentAt >= otpResendDelayMs) passwordResetSentAtByEmail.delete(sentEmail);
    }
    if (now - (passwordResetSentAtByEmail.get(email) || 0) < otpResendDelayMs) {
      return json(res, 429, { error: 'Wait a minute before requesting another password reset code.' });
    }
    passwordResetSentAtByEmail.set(email, now);
    delete session.pendingPasswordReset;

    const [users] = await db.execute('SELECT id FROM users WHERE email = ?', [email]);
    const user = users[0];
    if (!user) return json(res, 200, { message: 'If an account exists for that email, a reset code has been sent.' });

    const code = String(crypto.randomInt(100000, 1000000));
    const salt = crypto.randomBytes(16).toString('hex');
    const transport = nodemailer.createTransport({
      host: smtpHost,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === 'true',
      ...(smtpUser ? { auth: { user: smtpUser, pass: smtpPassword } } : {}),
    });
    try {
      await transport.sendMail({
        from: smtpFrom,
        to: email,
        subject: 'Your CortexWeb password reset code',
        text: `Your CortexWeb password reset code is ${code}. It expires in 10 minutes.`,
        html: `<p>Your CortexWeb password reset code is <strong>${code}</strong>.</p><p>It expires in 10 minutes.</p>`,
      });
    } catch (error) {
      passwordResetSentAtByEmail.delete(email);
      console.error(`Could not send password reset email: ${error.message}`);
      return json(res, 503, { error: 'Could not send a password reset email. Check the SMTP settings and try again.' });
    }

    session.pendingPasswordReset = {
      userId: Number(user.id),
      email,
      codeHash: crypto.createHash('sha256').update(`${salt}:${code}`).digest('hex'),
      salt,
      expiresAt: Date.now() + otpLifetimeMs,
      attempts: 0,
    };
    return json(res, 200, { message: 'If an account exists for that email, a reset code has been sent.' });
  }

  if (pathname === '/api/auth/password-reset/verify' && req.method === 'POST') {
    const body = await readBody(req);
    const pending = session.pendingPasswordReset;
    const email = textField(body.email, 254).toLowerCase();
    const code = String(body.code || '').trim();
    const newPassword = String(body.newPassword || '');
    if (!emailPattern.test(email) || newPassword.length < 8 || newPassword.length > 128 || newPassword !== String(body.confirmPassword || '')) {
      return json(res, 422, { error: 'Enter the reset code and matching new passwords (8–128 characters).' });
    }
    if (!pending || pending.expiresAt <= Date.now()) {
      delete session.pendingPasswordReset;
      return json(res, 400, { error: 'Your reset code expired. Request a new one.' });
    }
    if (pending.attempts >= 5) {
      delete session.pendingPasswordReset;
      return json(res, 429, { error: 'Too many incorrect codes. Request a new password reset code.' });
    }
    if (pending.email !== email) return json(res, 400, { error: 'This reset code is not valid for that email address.' });

    const submittedHash = crypto.createHash('sha256').update(`${pending.salt}:${code}`).digest();
    const expectedHash = Buffer.from(pending.codeHash, 'hex');
    if (!/^\d{6}$/.test(code) || !crypto.timingSafeEqual(submittedHash, expectedHash)) {
      pending.attempts += 1;
      return json(res, 422, { error: 'That password reset code is incorrect.' });
    }

    const [users] = await db.execute('SELECT id FROM users WHERE id = ? AND email = ?', [pending.userId, email]);
    if (!users[0]) {
      delete session.pendingPasswordReset;
      return json(res, 400, { error: 'This password reset request is no longer valid.' });
    }
    await db.execute('UPDATE users SET password_hash = ? WHERE id = ?', [hashPassword(newPassword), pending.userId]);
    for (const otherSession of sessions.values()) {
      if (otherSession.userId === pending.userId) otherSession.userId = null;
    }
    delete session.pendingPasswordReset;
    return json(res, 200, { message: 'Password reset successfully. Log in with your new password.' });
  }

  if (pathname === '/api/auth/account' && req.method === 'DELETE') {
    if (!requireUser(session, res)) return;
    const [users] = await db.execute('SELECT id FROM users WHERE id = ?', [session.userId]);
    if (!users[0]) {
      session.userId = null;
      return json(res, 404, { error: 'Account not found.' });
    }
    await db.execute('DELETE FROM users WHERE id = ?', [session.userId]);
    session.userId = null;
    return json(res, 200, { message: 'Account deleted.' });
  }

  if (pathname === '/api/auth/logout' && req.method === 'POST') {
    session.userId = null;
    return empty(res);
  }

  if (pathname === '/api/projects' && req.method === 'GET') {
    if (!requireUser(session, res)) return;
    const [rows] = await db.execute('SELECT * FROM projects WHERE user_id = ? ORDER BY updated_at DESC', [session.userId]);
    return json(res, 200, { projects: rows.map(projectView) });
  }

  if (pathname === '/api/projects' && req.method === 'POST') {
    if (!requireUser(session, res)) return;
    const body = await readBody(req);
    const input = validateProjectInput(body);
    const contentError = validateContent(body.content);
    if (input.error || contentError) return json(res, 422, { error: input.error || contentError.error });
    const [result] = await db.execute('INSERT INTO projects (user_id, name, client, type, brief, content_json) VALUES (?, ?, ?, ?, ?, ?)', [session.userId, input.name, input.client, input.type, input.brief, JSON.stringify(body.content || {})]);
    await logActivity(session.userId, Number(result.insertId), 'Project created', input.name, db);
    const [rows] = await db.execute('SELECT * FROM projects WHERE id = ?', [result.insertId]);
    return json(res, 201, { project: projectView(rows[0]) });
  }

  const projectMatch = pathname.match(/^\/api\/projects\/(\d+)(?:\/(publish|unpublish))?$/);
  if (projectMatch) {
    if (!requireUser(session, res)) return;
    const project = await ownedProject(projectMatch[1], session.userId, db);
    if (!project) return json(res, 404, { error: 'Project not found.' });
    const action = projectMatch[2];

    if (action === 'publish' && req.method === 'POST') {
      const base = slugify(project.name);
      let slug = base;
      let suffix = 2;
      while (true) {
        const [matches] = await db.execute('SELECT id FROM projects WHERE slug = ? AND id != ?', [slug, project.id]);
        if (!matches.length) break;
        slug = `${base}-${suffix++}`;
      }
      await db.execute('UPDATE projects SET slug = ?, status = ?, published_at = CURRENT_TIMESTAMP WHERE id = ?', [slug, 'Published', project.id]);
      await logActivity(session.userId, Number(project.id), 'Website published', `/site/${slug}`, db);
      const [rows] = await db.execute('SELECT * FROM projects WHERE id = ?', [project.id]);
      return json(res, 200, { project: projectView(rows[0]), publicUrl: `/site/${slug}` });
    }

    if (action === 'unpublish' && req.method === 'POST') {
      await db.execute('UPDATE projects SET status = ?, published_at = NULL WHERE id = ?', ['Draft', project.id]);
      await logActivity(session.userId, Number(project.id), 'Website unpublished', project.name, db);
      const [rows] = await db.execute('SELECT * FROM projects WHERE id = ?', [project.id]);
      return json(res, 200, { project: projectView(rows[0]) });
    }

    if (!action && req.method === 'PUT') {
      const body = await readBody(req);
      const contentError = validateContent(body.content);
      if (contentError) return json(res, 422, { error: contentError.error });
      const status = ['Draft', 'Published', 'Archived'].includes(body.status) ? body.status : project.status;
      const connection = await db.getConnection();
      let transactionOpen = false;
      try {
        await connection.beginTransaction();
        transactionOpen = true;
        const [lockedRows] = await connection.execute('SELECT content_json FROM projects WHERE id = ? AND user_id = ? FOR UPDATE', [project.id, session.userId]);
        if (!lockedRows[0]) {
          await connection.rollback();
          transactionOpen = false;
          return json(res, 404, { error: 'Project not found.' });
        }
        const previousContent = JSON.parse(lockedRows[0].content_json || '{}');
        const emptyDesign = body.content && (Array.isArray(body.content.builderPages) || Array.isArray(body.content.builderSections)) && !contentHasSections(body.content);
        if (emptyDesign && contentHasSections(previousContent) && body.confirmEmptyContent !== true) {
          await connection.rollback();
          transactionOpen = false;
          return json(res, 409, {
            code: 'EMPTY_CONTENT_REQUIRES_CONFIRMATION',
            error: 'This save would remove all saved website sections. Confirm that you want to replace the existing design with an empty one.'
          });
        }
        await connection.execute('UPDATE projects SET name = COALESCE(?, name), client = COALESCE(?, client), type = COALESCE(?, type), brief = COALESCE(?, brief), content_json = COALESCE(?, content_json), status = ? WHERE id = ?', [body.name ? String(body.name).slice(0, 100) : null, body.client ? String(body.client).slice(0, 80) : null, body.type ? String(body.type).slice(0, 40) : null, body.brief === undefined ? null : String(body.brief).slice(0, 2000), body.content === undefined ? null : JSON.stringify(body.content), status, project.id]);
        await connection.commit();
        transactionOpen = false;
      } catch (error) {
        if (transactionOpen) await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
      await logActivity(session.userId, Number(project.id), 'Project updated', body.name || project.name, db);
      const [rows] = await db.execute('SELECT * FROM projects WHERE id = ?', [project.id]);
      return json(res, 200, { project: projectView(rows[0]) });
    }

    if (!action && req.method === 'DELETE') {
      await db.execute('DELETE FROM projects WHERE id = ?', [project.id]);
      await logActivity(session.userId, null, 'Project deleted', project.name, db);
      return empty(res);
    }
  }

  if (pathname === '/api/activity' && req.method === 'GET') {
    if (!requireUser(session, res)) return;
    const [rows] = await db.execute('SELECT * FROM activity_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT 100', [session.userId]);
    return json(res, 200, { activity: rows });
  }

  if (pathname === '/api/integrations' && req.method === 'GET') {
    if (!requireUser(session, res)) return;
    const [rows] = await db.execute('SELECT * FROM integrations WHERE user_id = ? ORDER BY created_at DESC', [session.userId]);
    return json(res, 200, { integrations: rows });
  }

  if (pathname === '/api/integrations' && req.method === 'POST') {
    if (!requireUser(session, res)) return;
    const body = await readBody(req);
    const [projects] = await db.execute('SELECT id FROM projects WHERE id = ? AND user_id = ?', [Number(body.projectId), session.userId]);
    const name = textField(body.name, 100);
    if (!projects[0] || name.length < 2 || !validDatabaseTypes.has(body.type) || !validEnvironments.has(body.environment)) return json(res, 422, { error: 'A valid project, integration name, database type, and environment are required.' });
    const [result] = await db.execute('INSERT INTO integrations (user_id, project_id, name, type, environment) VALUES (?, ?, ?, ?, ?)', [session.userId, projects[0].id, name, body.type, body.environment]);
    await logActivity(session.userId, Number(projects[0].id), 'Demo integration added', name);
    const [rows] = await db.execute('SELECT * FROM integrations WHERE id = ?', [result.insertId]);
    return json(res, 201, { integration: rows[0] });
  }

  if (pathname === '/api/data/databases' && req.method === 'GET') {
    if (!requireUser(session, res)) return;
    const [rows] = await db.execute(
      'SELECT d.id, d.project_id, p.name AS project_name, d.name, d.source, d.host, d.port, d.schema_name, d.username, d.created_at FROM website_databases d JOIN projects p ON p.id = d.project_id WHERE d.user_id = ? ORDER BY d.created_at DESC',
      [session.userId]
    );
    return json(res, 200, { databases: rows });
  }

  if (pathname === '/api/data/databases' && req.method === 'POST') {
    if (!requireUser(session, res)) return;
    const body = await readBody(req);
    const projectId = Number(body.projectId);
    const name = textField(body.name, 100);
    const source = body.source;
    const [projects] = await db.execute('SELECT id FROM projects WHERE id = ? AND user_id = ?', [projectId, session.userId]);
    if (!projects[0] || name.length < 2 || !['managed', 'external'].includes(source)) {
      return json(res, 422, { error: 'Choose a project, display name, and supported database hosting type.' });
    }

    let host;
    let port;
    let schemaName;
    let username;
    let credentialsEncrypted;
    if (source === 'managed') {
      try {
        const target = hostedMySqlConnectionOptions();
        host = target.host;
        port = target.port;
        schemaName = `cwdb_${session.userId}_${crypto.randomBytes(6).toString('hex')}`;
        username = `cw_${session.userId}_${crypto.randomBytes(4).toString('hex')}`;
        const password = crypto.randomBytes(32).toString('hex');
        const accountHost = process.env.HOSTED_MYSQL_USER_HOST || 'localhost';
        const credentials = { host, port, username, password };
        credentialsEncrypted = encryptCredentials(credentials);
        const provisioner = createManagedPool();
        let schemaCreated = false;
        let userCreated = false;
        try {
          await provisioner.query(`CREATE DATABASE ${quoteIdentifier(schemaName)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
          schemaCreated = true;
          await provisioner.query('CREATE USER ?@? IDENTIFIED BY ?', [username, accountHost, password]);
          userCreated = true;
          await provisioner.query(
            `GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON ${quoteIdentifier(schemaName)}.* TO ?@?`,
            [username, accountHost]
          );
        } catch (error) {
          if (userCreated) {
            try { await provisioner.query('DROP USER IF EXISTS ?@?', [username, accountHost]); }
            catch (cleanupError) { console.error(`Could not remove partially created hosted MySQL user: ${cleanupError.message}`); }
          }
          if (schemaCreated) {
            try { await provisioner.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(schemaName)}`); }
            catch (cleanupError) { console.error(`Could not remove partially created hosted MySQL database: ${cleanupError.message}`); }
          }
          throw error;
        } finally {
          await provisioner.end();
        }
        const pool = createManagedPool(schemaName, credentials);
        try { await pool.query('SELECT 1'); }
        finally { await pool.end(); }
      } catch (error) {
        return json(res, 422, { error: `Could not create the CortexWeb-hosted MySQL database: ${error.message}` });
      }
    } else {
      host = textField(body.host, 253).toLowerCase();
      schemaName = String(body.schemaName || '').trim();
      username = textField(body.username, 128);
      const password = String(body.password || '');
      port = Number(body.port || 3306);
      if (!validIdentifier(schemaName) || !username || password.length < 1 || password.length > 500 || !Number.isInteger(port) || port < 1 || port > 65535) {
        return json(res, 422, { error: 'Enter a valid MySQL database name, host, port, username, and password.' });
      }
      const credentials = { host, port, username, password };
      try {
        credentialsEncrypted = encryptCredentials(credentials);
      } catch (error) {
        return json(res, 503, { error: error.message });
      }
      let pool;
      try {
        const createDatabasePool = await createExternalPool(credentials);
        try {
          await createDatabasePool.query(`CREATE DATABASE IF NOT EXISTS ${quoteIdentifier(schemaName)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
        } finally {
          await createDatabasePool.end();
        }
        pool = await createExternalPool(credentials, schemaName);
        await pool.query('SELECT 1');
      } catch (error) {
        return json(res, 422, { error: `Could not connect to MySQL or create the database: ${error.message}` });
      } finally {
        if (pool) await pool.end();
      }
    }

    const [result] = await db.execute(
      'INSERT INTO website_databases (user_id, project_id, name, source, host, port, schema_name, username, credentials_encrypted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [session.userId, projectId, name, source, host, port, schemaName, username, credentialsEncrypted]
    );
    await logActivity(session.userId, projectId, 'Website database created', name, db);
    const [rows] = await db.execute(
      'SELECT id, project_id, name, source, host, port, schema_name, username, created_at FROM website_databases WHERE id = ?',
      [result.insertId]
    );
    return json(res, 201, { database: rows[0] });
  }

  const databaseTablesMatch = pathname.match(/^\/api\/data\/databases\/(\d+)\/tables$/);
  if (databaseTablesMatch && req.method === 'GET') {
    if (!requireUser(session, res)) return;
    const databaseRecord = await ownedWorkspaceDatabase(databaseTablesMatch[1], session.userId, db);
    if (!databaseRecord) return json(res, 404, { error: 'Database not found.' });
    const [tables] = await db.execute(
      'SELECT id, database_id, table_name, columns_json, created_at FROM website_database_tables WHERE database_id = ? ORDER BY table_name',
      [databaseRecord.id]
    );
    return json(res, 200, { tables: tables.map((table) => ({ ...table, columns: JSON.parse(table.columns_json) })) });
  }

  if (databaseTablesMatch && req.method === 'POST') {
    if (!requireUser(session, res)) return;
    const databaseRecord = await ownedWorkspaceDatabase(databaseTablesMatch[1], session.userId, db);
    if (!databaseRecord) return json(res, 404, { error: 'Database not found.' });
    const body = await readBody(req);
    const tableName = String(body.name || '').trim();
    const columnResult = validateColumns(body.columns);
    if (!validIdentifier(tableName) || columnResult.error) return json(res, 422, { error: columnResult.error || 'Enter a valid table name.' });
    let pool;
    try {
      pool = workspaceDatabasePool(databaseRecord);
      await pool.query(createTableSql(tableName, columnResult.columns));
    } catch (error) {
      return json(res, 422, { error: `Could not create the MySQL table: ${error.message}` });
    } finally {
      if (pool) await pool.end();
    }
    const [result] = await db.execute(
      'INSERT INTO website_database_tables (database_id, table_name, columns_json) VALUES (?, ?, ?)',
      [databaseRecord.id, tableName, JSON.stringify(columnResult.columns)]
    );
    const [rows] = await db.execute('SELECT id, database_id, table_name, columns_json, created_at FROM website_database_tables WHERE id = ?', [result.insertId]);
    return json(res, 201, { table: { ...rows[0], columns: JSON.parse(rows[0].columns_json) } });
  }

  const databaseImportMatch = pathname.match(/^\/api\/data\/databases\/(\d+)\/import$/);
  if (databaseImportMatch && req.method === 'POST') {
    if (!requireUser(session, res)) return;
    const databaseRecord = await ownedWorkspaceDatabase(databaseImportMatch[1], session.userId, db);
    if (!databaseRecord) return json(res, 404, { error: 'Database not found.' });
    const body = await readBody(req);
    let tableName;
    let columns;
    let importedRows;
    try {
      if (String(body.format || '').toLowerCase() === 'sql') {
        const schema = parseSqlExport(body.sql);
        tableName = schema.tableName;
        columns = schema.columns;
        importedRows = importSql(body.sql, tableName, columns).map((row) => ({ values: Object.fromEntries(columns.map((column) => [column.name, row[column.name]])) }));
      } else if (String(body.format || '').toLowerCase() === 'json') {
        const dump = body.dump;
        tableName = String(dump?.table || '').trim();
        const schema = validateColumns(dump?.columns);
        if (schema.error) return json(res, 422, { error: schema.error });
        columns = schema.columns;
        const data = validateImportedRows(dump?.rows, columns);
        if (data.error) return json(res, 422, { error: data.error });
        importedRows = data.rows.map(({ values }) => ({ values }));
      } else {
        return json(res, 422, { error: 'Import format must be JSON or SQL.' });
      }
      if (!validIdentifier(tableName)) return json(res, 422, { error: 'The import contains an invalid table name.' });
      if (importedRows.length > 5000) return json(res, 422, { error: 'Import is limited to 5,000 rows.' });
    } catch (error) {
      return json(res, 422, { error: error.message });
    }

    let pool;
    let createdTable = false;
    let metadataId;
    try {
      pool = workspaceDatabasePool(databaseRecord);
      await pool.query(createTableSql(tableName, columns));
      createdTable = true;
      const [result] = await db.execute(
        'INSERT INTO website_database_tables (database_id, table_name, columns_json) VALUES (?, ?, ?)',
        [databaseRecord.id, tableName, JSON.stringify(columns)]
      );
      metadataId = result.insertId;
      if (importedRows.length) {
        const connection = await pool.getConnection();
        try {
          await connection.beginTransaction();
          for (const row of importedRows) {
            const names = columns.map((column) => column.name);
            await connection.execute(
              `INSERT INTO ${quoteIdentifier(tableName)} (${names.map(quoteIdentifier).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
              names.map((name) => row.values[name])
            );
          }
          await connection.commit();
        } catch (error) {
          await connection.rollback();
          throw error;
        } finally {
          connection.release();
        }
      }
      createdTable = false;
      metadataId = null;
      await logActivity(session.userId, Number(databaseRecord.project_id), 'Website table imported', `${tableName} · ${importedRows.length} rows`, db);
      return json(res, 201, { tableId: Number(metadataId), tableName, imported: importedRows.length });
    } catch (error) {
      if (metadataId) {
        await db.execute('DELETE FROM website_database_tables WHERE id = ?', [metadataId]);
      }
      if (createdTable && pool) {
        try {
          await pool.query(`DROP TABLE IF EXISTS ${quoteIdentifier(tableName)}`);
        } catch (cleanupError) {
          console.error(`Could not clean up imported MySQL table ${tableName}: ${cleanupError.message}`);
        }
      }
      return json(res, 502, { error: `MySQL table import failed: ${error.message}` });
    } finally {
      if (pool) await pool.end();
    }
  }

  const tableRowsMatch = pathname.match(/^\/api\/data\/tables\/(\d+)\/rows$/);
  if (tableRowsMatch && ['GET', 'POST'].includes(req.method)) {
    if (!requireUser(session, res)) return;
    const table = await ownedWorkspaceTable(tableRowsMatch[1], session.userId, db);
    if (!table) return json(res, 404, { error: 'Table not found.' });
    const columns = JSON.parse(table.columns_json);
    let pool;
    try {
      const credentials = decryptCredentials(table.credentials_encrypted);
      pool = workspaceDatabasePool(table);
      if (req.method === 'GET') {
        const [rows] = await pool.query(`SELECT * FROM ${quoteIdentifier(table.table_name)} ORDER BY id DESC LIMIT 500`);
        return json(res, 200, { table: { id: table.id, name: table.table_name, columns }, rows });
      }
      const body = await readBody(req);
      const validated = validateRow(body.values, columns);
      if (validated.error) return json(res, 422, { error: validated.error });
      const names = columns.map((column) => column.name);
      const [result] = await pool.execute(
        `INSERT INTO ${quoteIdentifier(table.table_name)} (${names.map(quoteIdentifier).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
        names.map((name) => validated.values[name])
      );
      return json(res, 201, { rowId: Number(result.insertId) });
    } catch (error) {
      return json(res, 502, { error: `MySQL table operation failed: ${error.message}` });
    } finally {
      if (pool) await pool.end();
    }
  }

  const tableRowUpdateMatch = pathname.match(/^\/api\/data\/tables\/(\d+)\/rows\/(\d+)$/);
  if (tableRowUpdateMatch && req.method === 'PUT') {
    if (!requireUser(session, res)) return;
    const table = await ownedWorkspaceTable(tableRowUpdateMatch[1], session.userId, db);
    if (!table) return json(res, 404, { error: 'Table not found.' });
    const body = await readBody(req);
    const columns = JSON.parse(table.columns_json);
    const validated = validateRow(body.values, columns);
    if (validated.error) return json(res, 422, { error: validated.error });
    let pool;
    try {
      pool = workspaceDatabasePool(table);
      const names = columns.map((column) => column.name);
      const [result] = await pool.execute(
        `UPDATE ${quoteIdentifier(table.table_name)} SET ${names.map((name) => `${quoteIdentifier(name)} = ?`).join(', ')} WHERE id = ?`,
        [...names.map((name) => validated.values[name]), Number(tableRowUpdateMatch[2])]
      );
      if (!result.affectedRows) {
        const [rows] = await pool.execute(`SELECT id FROM ${quoteIdentifier(table.table_name)} WHERE id = ?`, [Number(tableRowUpdateMatch[2])]);
        if (!rows[0]) return json(res, 404, { error: 'Row not found.' });
      }
      return json(res, 200, { updated: true });
    } catch (error) {
      return json(res, 502, { error: `MySQL row update failed: ${error.message}` });
    } finally {
      if (pool) await pool.end();
    }
  }

  const tableRowDeleteMatch = pathname.match(/^\/api\/data\/tables\/(\d+)\/rows\/(\d+)$/);
  if (tableRowDeleteMatch && req.method === 'DELETE') {
    if (!requireUser(session, res)) return;
    const table = await ownedWorkspaceTable(tableRowDeleteMatch[1], session.userId, db);
    if (!table) return json(res, 404, { error: 'Table not found.' });
    let pool;
    try {
      pool = workspaceDatabasePool(table);
      await pool.execute(`DELETE FROM ${quoteIdentifier(table.table_name)} WHERE id = ?`, [Number(tableRowDeleteMatch[2])]);
      return empty(res);
    } catch (error) {
      return json(res, 502, { error: `MySQL row delete failed: ${error.message}` });
    } finally {
      if (pool) await pool.end();
    }
  }

  const tableExportMatch = pathname.match(/^\/api\/data\/tables\/(\d+)\/export$/);
  if (tableExportMatch && req.method === 'GET') {
    if (!requireUser(session, res)) return;
    const table = await ownedWorkspaceTable(tableExportMatch[1], session.userId, db);
    if (!table) return json(res, 404, { error: 'Table not found.' });
    const columns = JSON.parse(table.columns_json);
    let pool;
    try {
      pool = workspaceDatabasePool(table);
      const [rows] = await pool.query(`SELECT * FROM ${quoteIdentifier(table.table_name)} ORDER BY id LIMIT 5001`);
      if (rows.length > 5000) return json(res, 413, { error: 'Export is limited to 5,000 rows at a time.' });
      const format = new URL(req.url, 'http://localhost').searchParams.get('format') || 'json';
      if (format === 'sql') {
        const content = exportSql(table.table_name, columns, rows);
        if (Buffer.byteLength(content, 'utf8') > 900_000) return json(res, 413, { error: 'Export is limited to 900 KB at a time. Export fewer rows or reduce the row data.' });
        res.writeHead(200, {
          'content-type': 'text/plain; charset=utf-8',
          'content-disposition': `attachment; filename="${table.table_name}.sql"`,
          'cache-control': 'no-store',
        });
        return res.end(content);
      }
      if (format !== 'json') return json(res, 422, { error: 'Choose JSON or SQL export.' });
      const content = JSON.stringify({ table: table.table_name, columns, rows }, null, 2);
      if (Buffer.byteLength(content, 'utf8') > 900_000) return json(res, 413, { error: 'Export is limited to 900 KB at a time. Export fewer rows or reduce the row data.' });
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="${table.table_name}.json"`,
        'cache-control': 'no-store',
      });
      return res.end(content);
    } catch (error) {
      return json(res, 502, { error: `MySQL export failed: ${error.message}` });
    } finally {
      if (pool) await pool.end();
    }
  }

  const tableImportMatch = pathname.match(/^\/api\/data\/tables\/(\d+)\/import$/);
  if (tableImportMatch && req.method === 'POST') {
    if (!requireUser(session, res)) return;
    const table = await ownedWorkspaceTable(tableImportMatch[1], session.userId, db);
    if (!table) return json(res, 404, { error: 'Table not found.' });
    const body = await readBody(req);
    const columns = JSON.parse(table.columns_json);
    let importedRows;
    try {
      const format = String(body.format || '').toLowerCase();
      if (format === 'sql') {
        importedRows = importSql(body.sql, table.table_name, columns).map((row) => ({ id: null, values: Object.fromEntries(columns.map((column) => [column.name, row[column.name]])) }));
      } else if (format === 'json') {
        const result = validateImportedRows(body.rows, columns);
        if (result.error) return json(res, 422, { error: result.error });
        importedRows = result.rows;
      } else {
        return json(res, 422, { error: 'Import format must be JSON or SQL.' });
      }
      if (importedRows.length > 5000) return json(res, 422, { error: 'Import is limited to 5,000 rows.' });
      importedRows = importedRows.map(({ values }) => ({ id: null, values }));
    } catch (error) {
      return json(res, 422, { error: error.message });
    }
    let pool;
    let connection;
    try {
      pool = workspaceDatabasePool(table);
      connection = await pool.getConnection();
      await connection.beginTransaction();
      const columnsWithId = ['id', ...columns.map((column) => column.name)];
      for (const row of importedRows) {
        const names = row.id ? columnsWithId : columns.map((column) => column.name);
        const values = row.id ? [row.id, ...columns.map((column) => row.values[column.name])] : columns.map((column) => row.values[column.name]);
        await connection.execute(
          `INSERT INTO ${quoteIdentifier(table.table_name)} (${names.map(quoteIdentifier).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
          values
        );
      }
      await connection.commit();
      return json(res, 200, { imported: importedRows.length });
    } catch (error) {
      if (connection) await connection.rollback();
      return json(res, 502, { error: `MySQL import failed: ${error.message}` });
    } finally {
      connection?.release();
      if (pool) await pool.end();
    }
  }

  if (pathname === '/api/submissions' && req.method === 'GET') {
    if (!requireUser(session, res)) return;
    const [rows] = await db.execute('SELECT s.id, s.project_id, p.name AS project_name, s.form_type, s.name, s.email, s.message, s.created_at FROM submissions s JOIN projects p ON p.id = s.project_id WHERE p.user_id = ? ORDER BY s.created_at DESC LIMIT 300', [session.userId]);
    return json(res, 200, { submissions: rows });
  }

  const submissionsMatch = pathname.match(/^\/api\/projects\/(\d+)\/submissions$/);
  if (submissionsMatch && req.method === 'GET') {
    if (!requireUser(session, res)) return;
    const project = await ownedProject(submissionsMatch[1], session.userId);
    if (!project) return json(res, 404, { error: 'Project not found.' });
    const [rows] = await db.execute('SELECT id, form_type, name, email, message, created_at FROM submissions WHERE project_id = ? ORDER BY created_at DESC LIMIT 200', [project.id]);
    return json(res, 200, { submissions: rows });
  }

  const publicSubmissionMatch = pathname.match(/^\/api\/public\/([^/]+)\/submissions$/);
  if (publicSubmissionMatch && req.method === 'POST') {
    const [projects] = await db.execute('SELECT id, user_id FROM projects WHERE slug = ? AND status = ?', [publicSubmissionMatch[1], 'Published']);
    const project = projects[0];
    if (!project) return json(res, 404, { error: 'Website not found.' });
    const body = await readBody(req);
    const name = textField(body.name || 'Website visitor', 80);
    const email = textField(body.email, 160).toLowerCase();
    const message = textField(body.message, 2000);
    const formType = textField(body.formType || 'contact', 30);
    if (!validFormTypes.has(formType) || name.length < 2 || !emailPattern.test(email) || message.length < 5) return json(res, 422, { error: 'Enter your name, a valid email, and a message of at least 5 characters.' });
    const [result] = await db.execute('INSERT INTO submissions (project_id, form_type, name, email, message) VALUES (?, ?, ?, ?, ?)', [project.id, formType, name, email, message]);
    await logActivity(Number(project.user_id), Number(project.id), 'New website submission', `${formType} · ${email}`);
    return json(res, 201, { submissionId: Number(result.insertId), message: 'Thanks, your message was received.' });
  }

  const publicMatch = pathname.match(/^\/api\/public\/([^/]+)$/);
  if (publicMatch && req.method === 'GET') {
    const [rows] = await db.execute('SELECT * FROM projects WHERE slug = ? AND status = ?', [publicMatch[1], 'Published']);
    return rows[0] ? json(res, 200, { website: projectView(rows[0]) }) : json(res, 404, { error: 'Website not found.' });
  }

  return json(res, 404, { error: 'API route not found.' });
}

async function requestHandler(req, res) {
  const session = sessionFor(req, res);
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);
  try {
    if (pathname.startsWith('/api/')) return await api(req, res, session, pathname, db);
    if (pathname.startsWith('/site/')) {
  const sitePath = pathname.slice(6);
  const parts = sitePath.split('/');

  // /site/<slug> -> published website
  if (parts.length === 1) {
    const [rows] = await db.execute(
      'SELECT id FROM projects WHERE slug = ? AND status = ?',
      [parts[0], 'Published']
    );

    if (!rows[0]) return json(res, 404, { error: 'Website not found.' });

    const filePath = path.join(root, 'index.html');
    res.writeHead(200, { 'content-type': mimeTypes['.html'] });
    return fs.createReadStream(filePath).pipe(res);
  }

  // /site/<slug>/<asset> -> serve CSS, JS, images, etc.
  const assetPath = parts.slice(1).join('/');
  const filePath = path.resolve(root, assetPath);

  if (
    (filePath !== root && !filePath.startsWith(`${root}${path.sep}`)) ||
    !fs.existsSync(filePath) ||
    fs.statSync(filePath).isDirectory()
  ) {
    return json(res, 404, { error: 'Not found.' });
  }

  res.writeHead(200, {
    'content-type': mimeTypes[path.extname(filePath)] || 'application/octet-stream'
  });

  return fs.createReadStream(filePath).pipe(res);
}
    if (['/', '/register', '/connect-database', '/database'].includes(pathname)) {
      const filePath = path.join(root, 'index.html');
      res.writeHead(200, { 'content-type': mimeTypes['.html'] });
      return fs.createReadStream(filePath).pipe(res);
    }
    const filePath = path.resolve(root, `.${pathname}`);
    if ((filePath !== root && !filePath.startsWith(`${root}${path.sep}`)) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) return json(res, 404, { error: 'Not found.' });
    res.writeHead(200, { 'content-type': mimeTypes[path.extname(filePath)] || 'application/octet-stream' });
    return fs.createReadStream(filePath).pipe(res);
  } catch (error) {
    console.error(error);
    return json(res, error.message === 'Payload too large' ? 413 : 500, { error: 'Unexpected server error.' });
  }
}

async function startServer() {
  try {
    db = createPool();
    await initializeSchema(db);
    http.createServer(requestHandler).listen(port, () => console.log(`CortexWeb running at http://localhost:${port} (MySQL)`));
  } catch (error) {
    console.error(`Could not start CortexWeb with MySQL: ${error.message}`);
    await db?.end();
    process.exitCode = 1;
  }
}

if (require.main === module) startServer();

module.exports = { api, requestHandler };
