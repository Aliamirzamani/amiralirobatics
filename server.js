import { createHmac, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';

const ROOT = process.cwd();
const PORT = Number(process.env.PORT) || 3000;
const COOKIE_NAME = 'amirali_admin_session';
const SESSION_SECONDS = 8 * 60 * 60;
const MAX_BODY_BYTES = 16 * 1024;
const PUBLIC_FILES = new Set([
  'index.html', 'admin.html', 'assignments.html', 'learner.html',
  'app.js', 'admin.js', 'assignments.js', 'style.css', 'admin.css', 'material.css', 'ux.css', 'logo.jpg', 'hero-logo.png'
]);
const MIME_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.js': 'text/javascript; charset=utf-8'
};

let pool;
let databaseReady;
const loginAttempts = new Map();

function json(response, status, data, headers = {}) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers
  });
  response.end(JSON.stringify(data));
}

function requestOrigin(request) {
  const forwardedProtocol = String(request.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const protocol = forwardedProtocol || (request.socket.encrypted ? 'https' : 'http');
  return `${protocol}://${request.headers.host}`;
}

function originAllowed(request) {
  return request.headers.origin === requestOrigin(request);
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(String(left));
  const rightBuffer = Buffer.from(String(right));
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function encode(value) {
  return Buffer.from(value).toString('base64url');
}

function sessionToken(secret) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const payload = encode(JSON.stringify({ sub: 'admin', exp: issuedAt + SESSION_SECONDS }));
  const signature = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function hasValidSession(request) {
  const secret = process.env.ADMIN_SESSION_SECRET;
  if (!secret || secret.length < 32) return false;
  const cookieHeader = request.headers.cookie || '';
  const cookie = cookieHeader.split(';').map(part => part.trim()).find(part => part.startsWith(`${COOKIE_NAME}=`));
  if (!cookie) return false;
  const [payload, signature, extra] = cookie.slice(COOKIE_NAME.length + 1).split('.');
  if (!payload || !signature || extra) return false;
  const expected = createHmac('sha256', secret).update(payload).digest();
  let actual;
  try {
    actual = Buffer.from(signature, 'base64url');
  } catch {
    return false;
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return false;
  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return session.sub === 'admin' && Number.isInteger(session.exp) && session.exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

function cookieHeader(request, value, maxAge = SESSION_SECONDS) {
  const secure = process.env.NODE_ENV === 'production' || requestOrigin(request).startsWith('https://');
  return `${COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

function sessionConfigured() {
  return Boolean(
    process.env.ADMIN_PHONE &&
    process.env.ADMIN_PASSWORD && process.env.ADMIN_PASSWORD.length >= 16 &&
    process.env.ADMIN_SESSION_SECRET && process.env.ADMIN_SESSION_SECRET.length >= 32
  );
}

function getPool() {
  if (pool) return pool;
  const connectionString = process.env.MYSQL_URL || process.env.DATABASE_URL;
  if (connectionString) {
    pool = import('mysql2/promise').then(({ createPool }) => createPool(connectionString));
    return pool;
  }
  const host = process.env.MYSQL_HOST || process.env.DB_HOST;
  const user = process.env.MYSQL_USER || process.env.DB_USER;
  const password = process.env.MYSQL_PASSWORD || process.env.DB_PASSWORD;
  const database = process.env.MYSQL_DATABASE || process.env.DB_NAME;
  if (!host || !user || !password || !database) return null;
  pool = import('mysql2/promise').then(({ createPool }) => createPool({
    host,
    port: Number(process.env.MYSQL_PORT || process.env.DB_PORT) || 3306,
    user,
    password,
    database,
    waitForConnections: true,
    connectionLimit: 5,
    queueLimit: 0,
    charset: 'utf8mb4'
  }));
  return pool;
}

async function ensureDatabase() {
  const pendingPool = getPool();
  if (!pendingPool) throw new Error('پایگاه داده تنظیم نشده است.');
  if (!databaseReady) {
    databaseReady = pendingPool.then(async databasePool => {
      const migration = await readFile(resolve(ROOT, 'migrations/0001_liara_mysql.sql'), 'utf8');
      await databasePool.query(migration);
      return databasePool;
    }).catch(error => {
      databaseReady = undefined;
      throw error;
    });
  }
  return databaseReady;
}

async function readJson(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) throw Object.assign(new Error('حجم درخواست بیش از حد مجاز است.'), { status: 413 });
  }
  try {
    return JSON.parse(body || '{}');
  } catch {
    throw Object.assign(new Error('اطلاعات ارسالی قابل‌خواندن نیست.'), { status: 400 });
  }
}

function validCourse(course) {
  return course && typeof course.title === 'string' && course.title.trim().length >= 2 && course.title.trim().length <= 120 &&
    typeof (course.description ?? '') === 'string' && (course.description ?? '').length <= 1000 &&
    typeof (course.level ?? 'مقدماتی') === 'string' && (course.level ?? 'مقدماتی').length <= 40 &&
    (course.published === undefined || typeof course.published === 'boolean');
}

function isRateLimited(request) {
  const key = request.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const attempt = loginAttempts.get(key);
  if (!attempt || now - attempt.firstAttempt > 15 * 60 * 1000) {
    loginAttempts.set(key, { firstAttempt: now, failures: 0 });
    return false;
  }
  return attempt.failures >= 5;
}

function recordLoginFailure(request) {
  const key = request.socket.remoteAddress || 'unknown';
  const attempt = loginAttempts.get(key) || { firstAttempt: Date.now(), failures: 0 };
  attempt.failures += 1;
  loginAttempts.set(key, attempt);
}

async function handleApi(request, response, url) {
  const path = url.pathname;
  if (path === '/api/admin/session') {
    if (request.method !== 'GET') return json(response, 405, { error: 'روش درخواست پشتیبانی نمی‌شود.' }, { allow: 'GET' });
    if (!sessionConfigured()) return json(response, 503, { authenticated: false, error: 'تنظیمات محرمانهٔ ورود مدیر هنوز وارد نشده است.' });
    return json(response, 200, { authenticated: hasValidSession(request) });
  }

  if (path === '/api/admin/login') {
    if (request.method !== 'POST') return json(response, 405, { error: 'روش درخواست پشتیبانی نمی‌شود.' }, { allow: 'POST' });
    if (!originAllowed(request)) return json(response, 403, { error: 'درخواست نامعتبر است.' });
    if (!sessionConfigured()) return json(response, 503, { error: 'تنظیمات محرمانهٔ ورود مدیر کامل نیست.' });
    if (isRateLimited(request)) return json(response, 429, { error: 'تلاش‌های ورود زیاد است؛ ۱۵ دقیقه بعد دوباره تلاش کن.' });
    const credentials = await readJson(request);
    const phone = typeof credentials.phone === 'string' ? credentials.phone.trim() : '';
    const password = typeof credentials.password === 'string' ? credentials.password : '';
    if (!safeEqual(phone, process.env.ADMIN_PHONE) || !safeEqual(password, process.env.ADMIN_PASSWORD)) {
      recordLoginFailure(request);
      return json(response, 401, { error: 'شماره تلفن یا رمز عبور نادرست است.' });
    }
    loginAttempts.delete(request.socket.remoteAddress || 'unknown');
    return json(response, 200, { authenticated: true }, { 'set-cookie': cookieHeader(request, sessionToken(process.env.ADMIN_SESSION_SECRET)) });
  }

  if (path === '/api/admin/logout') {
    if (request.method !== 'POST') return json(response, 405, { error: 'روش درخواست پشتیبانی نمی‌شود.' }, { allow: 'POST' });
    if (!originAllowed(request)) return json(response, 403, { error: 'درخواست نامعتبر است.' });
    return json(response, 200, { authenticated: false }, { 'set-cookie': cookieHeader(request, '', 0) });
  }

  if (path === '/api/courses') {
    if (request.method !== 'GET') return json(response, 405, { error: 'روش درخواست پشتیبانی نمی‌شود.' }, { allow: 'GET' });
    try {
      const databasePool = await ensureDatabase();
      const [courses] = await databasePool.query('SELECT id, title, description, level FROM courses WHERE published = 1 ORDER BY id DESC');
      return json(response, 200, { courses });
    } catch {
      return json(response, 200, { courses: [] });
    }
  }

  if (path !== '/api/admin/courses') return json(response, 404, { error: 'نشانی پیدا نشد.' });
  if (!sessionConfigured() || !hasValidSession(request)) return json(response, 401, { error: 'ابتدا وارد پنل مدیریت شو.' });
  if (['POST', 'PUT', 'DELETE'].includes(request.method) && !originAllowed(request)) return json(response, 403, { error: 'درخواست نامعتبر است.' });

  let databasePool;
  try {
    databasePool = await ensureDatabase();
  } catch {
    return json(response, 503, { error: 'پایگاه داده آماده نیست؛ تنظیمات اتصال MySQL را در لیارا وارد کن.' });
  }

  if (request.method === 'GET') {
    const [courses] = await databasePool.query('SELECT id, title, description, level, published, created_at, updated_at FROM courses ORDER BY id DESC');
    return json(response, 200, { courses });
  }
  if (request.method === 'POST') {
    const course = await readJson(request);
    if (!validCourse(course)) return json(response, 400, { error: 'عنوان دوره و اطلاعات واردشده را بررسی کن.' });
    const [result] = await databasePool.execute('INSERT INTO courses (title, description, level, published) VALUES (?, ?, ?, ?)', [
      course.title.trim(), course.description ?? '', course.level ?? 'مقدماتی', course.published ? 1 : 0
    ]);
    return json(response, 201, { id: result.insertId });
  }
  if (request.method === 'PUT') {
    const id = Number(url.searchParams.get('id'));
    const course = await readJson(request);
    if (!Number.isSafeInteger(id) || id < 1 || !validCourse(course)) return json(response, 400, { error: 'شناسه یا اطلاعات دوره معتبر نیست.' });
    const [result] = await databasePool.execute('UPDATE courses SET title = ?, description = ?, level = ?, published = ? WHERE id = ?', [
      course.title.trim(), course.description ?? '', course.level ?? 'مقدماتی', course.published ? 1 : 0, id
    ]);
    if (!result.affectedRows) return json(response, 404, { error: 'این دوره پیدا نشد.' });
    return json(response, 200, { updated: true });
  }
  if (request.method === 'DELETE') {
    const id = Number(url.searchParams.get('id'));
    if (!Number.isSafeInteger(id) || id < 1) return json(response, 400, { error: 'شناسهٔ دوره معتبر نیست.' });
    const [result] = await databasePool.execute('DELETE FROM courses WHERE id = ?', [id]);
    if (!result.affectedRows) return json(response, 404, { error: 'این دوره پیدا نشد.' });
    return json(response, 200, { deleted: true });
  }
  return json(response, 405, { error: 'روش درخواست پشتیبانی نمی‌شود.' }, { allow: 'GET, POST, PUT, DELETE' });
}

async function serveStatic(request, response, url) {
  if (!['GET', 'HEAD'].includes(request.method)) {
    response.writeHead(405, { allow: 'GET, HEAD' });
    return response.end();
  }
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    response.writeHead(400);
    return response.end();
  }
  const filename = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (!PUBLIC_FILES.has(filename)) {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    return response.end('صفحه پیدا نشد.');
  }
  const filePath = resolve(ROOT, filename);
  if (!filePath.startsWith(`${ROOT}${sep}`)) {
    response.writeHead(404);
    return response.end();
  }
  try {
    const fileInfo = await stat(filePath);
    response.writeHead(200, {
      'content-type': MIME_TYPES[extname(filename)] || 'application/octet-stream',
      'content-length': fileInfo.size,
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff'
    });
    if (request.method === 'HEAD') return response.end();
    return createReadStream(filePath).pipe(response);
  } catch {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    return response.end('صفحه پیدا نشد.');
  }
}

const server = createServer(async (request, response) => {
  response.setHeader('x-content-type-options', 'nosniff');
  response.setHeader('referrer-policy', 'same-origin');
  response.setHeader('x-frame-options', 'DENY');
  const url = new URL(request.url || '/', requestOrigin(request));
  try {
    if (url.pathname.startsWith('/api/')) await handleApi(request, response, url);
    else await serveStatic(request, response, url);
  } catch (error) {
    if (!response.headersSent) json(response, error.status || 500, { error: error.status ? error.message : 'خطای داخلی سرور.' });
    else response.destroy(error);
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Amirali Robotics listening on port ${PORT}`);
});
