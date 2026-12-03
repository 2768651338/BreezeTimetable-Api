'use strict';

const { hashPassword, verifyPassword, newToken } = require('./auth');
const { tokenHash, importSchema } = require('./db');
const { HttpError, text, readBody, ok } = require('./http');
const { rebrand } = require('./brand');
const { resolveAiSettings } = require('./integrations');

/** 密钥只展示首尾少量字符，任何响应都不回显明文。 */
function maskSecret(secret) {
  const value = String(secret);
  if (value.length <= 8) return '*'.repeat(value.length);
  return value.slice(0, 3) + '*'.repeat(Math.min(12, value.length - 6)) + value.slice(-4);
}

async function administrator(db, req) {
  const token = req.headers['x-admin-token'];
  if (typeof token !== 'string' || token.length > 128) return null;
  return db.get('SELECT a.id, a.name, a.password_hash FROM admin_sessions s JOIN admins a ON a.id = s.admin_id ' +
    'WHERE s.token_hash = ? AND s.expires_at > ?', [tokenHash(token), Date.now()]);
}

function mutation(req, form) {
  if (form.csrf !== req.headers['x-admin-token']) throw new HttpError(403, '管理请求校验失败，请刷新后重试');
}

function safeUrl(value) {
  if (!value) return '';
  let url;
  try { url = new URL(value); } catch { throw new HttpError(400, '链接格式无效'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new HttpError(400, '链接格式无效');
  return url.toString();
}

async function handleAdmin(req, res, db, url, env) {
  const route = url.pathname;
  if (route === '/admin' || route === '/admin/') {
    res.writeHead(308, { Location: env.ADMIN_URL || 'http://127.0.0.1:3000/' }); res.end(); return true;
  }
  if (!route.startsWith('/admin/api/')) return false;
  if (route === '/admin/api/login' && req.method === 'POST') {
    const form = await readBody(req, 16384);
    const name = text(form.name, 100, '管理员账号', true);
    const password = typeof form.password === 'string' ? form.password : '';
    if (password.length > 1024) throw new HttpError(403, '管理员账号或密码错误');
    const session = await db.transaction(async (tx) => {
      const admin = await tx.get('SELECT * FROM admins WHERE name = ? FOR UPDATE', [name]);
      if (!admin || !verifyPassword(password, admin.password_hash)) throw new HttpError(403, '管理员账号或密码错误');
      const token = newToken();
      await tx.run('DELETE FROM admin_sessions WHERE admin_id = ? AND expires_at <= ?', [admin.id, Date.now()]);
      await tx.run('INSERT INTO admin_sessions(token_hash, admin_id, expires_at, created_at) VALUES(?, ?, ?, ?)',
        [tokenHash(token), admin.id, Date.now() + 8 * 3600000, Date.now()]);
      return { token, name: admin.name, mustChangePassword: verifyPassword('123456', admin.password_hash), expiresIn: 28800 };
    });
    ok(res, session); return true;
  }
  if (!['GET', 'POST'].includes(req.method)) throw new HttpError(405, '请求方法不支持');
  const admin = await administrator(db, req);
  if (!admin) throw new HttpError(401, '管理登录已失效，请重新登录');
  if (verifyPassword('123456', admin.password_hash) && route !== '/admin/api/password' && route !== '/admin/api/logout') {
    throw new HttpError(403, '请先修改默认管理员密码，再继续使用管理后台', 428);
  }
  if (route === '/admin/api/password' && req.method === 'POST') {
    const form = await readBody(req, 32768); mutation(req, form);
    const currentPassword = typeof form.currentPassword === 'string' ? form.currentPassword : '';
    const newPassword = typeof form.newPassword === 'string' ? form.newPassword : '';
    const confirmPassword = typeof form.confirmPassword === 'string' ? form.confirmPassword : '';
    if (currentPassword.length > 1024 || !verifyPassword(currentPassword, admin.password_hash)) throw new HttpError(403, '当前密码错误');
    if (newPassword.length < 8 || newPassword.length > 1024) throw new HttpError(400, '新密码长度须为 8 至 1024 个字符');
    if (newPassword !== confirmPassword) throw new HttpError(400, '两次输入的新密码不一致');
    if (newPassword === currentPassword) throw new HttpError(400, '新密码不能与当前密码相同');
    if (newPassword === '123456') throw new HttpError(400, '不能继续使用默认管理员密码');
    const currentTokenHash = tokenHash(req.headers['x-admin-token']);
    await db.transaction(async (tx) => {
      const current = await tx.get('SELECT password_hash FROM admins WHERE id = ? FOR UPDATE', [admin.id]);
      if (!await tx.get('SELECT token_hash FROM admin_sessions WHERE admin_id = ? AND token_hash = ? AND expires_at > ?', [admin.id, currentTokenHash, Date.now()])) {
        throw new HttpError(401, '管理登录已失效，请重新登录');
      }
      if (!current || !verifyPassword(currentPassword, current.password_hash)) throw new HttpError(403, '当前密码错误');
      await tx.run('UPDATE admins SET password_hash = ? WHERE id = ?', [hashPassword(newPassword), admin.id]);
      await tx.run('DELETE FROM admin_sessions WHERE admin_id = ? AND token_hash <> ?', [admin.id, currentTokenHash]);
    });
    ok(res, { message: '管理员密码已更新' }); return true;
  }
  if (route === '/admin/api/logout' && req.method === 'POST') {
    const form = await readBody(req, 16384); mutation(req, form);
    await db.run('DELETE FROM admin_sessions WHERE token_hash = ?', [tokenHash(req.headers['x-admin-token'])]);
    ok(res, null); return true;
  }
  if (route === '/admin/api/data/refresh' && req.method === 'POST') {
    const form = await readBody(req, 16384); mutation(req, form);
    // 与 /admin/api/password 同一套服务端密码校验：只比对 scrypt 哈希，任何响应与日志都不携带密码。
    const password = typeof form.password === 'string' ? form.password : '';
    if (password.length > 1024 || !verifyPassword(password, admin.password_hash)) {
      console.error('[' + new Date().toISOString() + '] 管理员 ' + admin.name + ' 刷新数据表被拒绝：密码校验未通过');
      throw new HttpError(403, '管理员密码错误，未执行数据表刷新');
    }
    const startedAt = Date.now();
    // 与命令行初始化共用 importSchema，脚本只有 CREATE TABLE IF NOT EXISTS，不会清空或改写业务数据。
    try {
      await db.withLock('refresh-schema', async () => { await importSchema(env); });
    } catch (error) {
      // 失败时只回传可操作的提示，具体错误码留在服务端日志，避免把库结构细节透给前端。
      console.error('[' + new Date().toISOString() + '] 管理员 ' + admin.name + ' 刷新数据表失败：' +
        (error?.code || error?.name || 'Error') + '，耗时 ' + (Date.now() - startedAt) + 'ms');
      throw new HttpError(500, '数据表刷新失败，请查看服务端日志后重试');
    }
    const tables = await db.get('SELECT COUNT(*) AS count FROM information_schema.tables WHERE table_schema = DATABASE()');
    const elapsedMs = Date.now() - startedAt;
    console.log('[' + new Date().toISOString() + '] 管理员 ' + admin.name + ' 刷新数据表：已重新导入 ' +
      (tables?.count || 0) + ' 张表，耗时 ' + elapsedMs + 'ms');
    ok(res, { message: '数据表已重新导入', tables: tables?.count || 0, elapsedMs }); return true;
  }
  if (route === '/admin/api/overview' && req.method === 'GET') {
    const row = await db.get('SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM timetables) AS backups, ' +
      '(SELECT COUNT(*) FROM shares) AS shares, (SELECT COUNT(*) FROM sessions) AS sessions, ' +
      '(SELECT COUNT(*) FROM sessions WHERE expires_at > ?) AS activeSessions', [Date.now()]);
    const ai = await resolveAiSettings(env, db);
    ok(res, { ...row, integrations: { sms: false, ai: ai.configured, uniVerify: Boolean(env.UNIVERIFY_VERIFY_URL) }, administrator: admin.name }); return true;
  }
  if (route === '/admin/api/users' && req.method === 'GET') {
    const query = text(url.searchParams.get('q') || '', 100, '搜索内容');
    const page = Math.max(1, Number(url.searchParams.get('page') || 1)); const size = 30;
    if (!Number.isSafeInteger(page) || !Number.isSafeInteger((page - 1) * size)) throw new HttpError(400, '页码无效');
    const where = query ? "WHERE u.name LIKE ? ESCAPE '!' OR CAST(u.id AS CHAR) = ?" : '';
    const escaped = '%' + query.replace(/[!%_]/g, '!$&') + '%';
    const args = query ? [escaped, query] : [];
    const total = (await db.get('SELECT COUNT(*) AS count FROM users u ' + where, args)).count;
    const rows = await db.all('SELECT u.id, u.name, u.phone, u.disabled, u.created_at, ' +
      '(SELECT updated_at FROM timetables WHERE uid = u.id) AS backup_at, ' +
      '(SELECT COUNT(*) FROM sessions WHERE uid = u.id AND expires_at > ?) AS sessions, ' +
      "EXISTS(SELECT 1 FROM push_bindings WHERE uid = u.id AND app_type = 'timetable') AS push_bound " +
      'FROM users u ' + where + ' ORDER BY u.id DESC LIMIT ? OFFSET ?', [Date.now(), ...args, size, (page - 1) * size]);
    ok(res, { rows, total, page, pageSize: size }); return true;
  }
  if (route === '/admin/api/users/update' && req.method === 'POST') {
    const form = await readBody(req, 16384); mutation(req, form);
    const uid = Number(form.uid);
    if (!Number.isSafeInteger(uid) || uid < 1 || !['0', '1'].includes(form.disabled)) throw new HttpError(400, '用户或状态无效');
    await db.transaction(async (tx) => {
      if (!await tx.get('SELECT id FROM users WHERE id = ? FOR UPDATE', [uid])) throw new HttpError(404, '用户不存在');
      await tx.run('UPDATE users SET disabled = ? WHERE id = ?', [Number(form.disabled), uid]);
      if (form.disabled === '1') {
        await tx.run('DELETE FROM sessions WHERE uid = ?', [uid]);
        await tx.run('DELETE FROM push_bindings WHERE uid = ?', [uid]);
      }
    }); ok(res, null); return true;
  }
  if (route === '/admin/api/sessions/revoke' && req.method === 'POST') {
    const form = await readBody(req, 16384); mutation(req, form);
    const uid = Number(form.uid);
    if (!Number.isSafeInteger(uid) || uid < 1) throw new HttpError(400, '用户编号无效');
    await db.transaction(async (tx) => {
      await tx.get('SELECT id FROM users WHERE id = ? FOR UPDATE', [uid]);
      await tx.run('DELETE FROM sessions WHERE uid = ?', [uid]);
    }); ok(res, null); return true;
  }
  if (route === '/admin/api/backups' && req.method === 'GET') {
    const rows = await db.all('SELECT u.id AS uid, u.name, OCTET_LENGTH(t.payload) AS bytes, t.updated_at ' +
      'FROM timetables t JOIN users u ON u.id = t.uid ORDER BY t.updated_at DESC LIMIT 300');
    ok(res, { rows }); return true;
  }
  if (route === '/admin/api/shares' && req.method === 'GET') {
    const rows = await db.all('SELECT s.code, u.name, s.created_at, s.expires_at, OCTET_LENGTH(s.payload) AS bytes ' +
      'FROM shares s LEFT JOIN users u ON u.id = s.uid ORDER BY s.created_at DESC LIMIT 300');
    ok(res, { rows }); return true;
  }
  if (route === '/admin/api/shares/revoke' && req.method === 'POST') {
    const form = await readBody(req, 16384); mutation(req, form);
    const code = text(form.code, 6, '分享口令', true);
    if (!(await db.run('DELETE FROM shares WHERE code = ?', [code])).affectedRows) throw new HttpError(404, '分享口令不存在');
    ok(res, null); return true;
  }
  if (route === '/admin/api/config' && req.method === 'GET') {
    const rows = await db.all('SELECT setting_key, value FROM app_settings');
    const config = Object.fromEntries(rows.map((row) => [row.setting_key, row.value]));
    config.name = rebrand(config.name); config.description = rebrand(config.description);
    // AI 密钥只回状态与掩码，绝不回显明文（管理员也无法通过响应读回）。
    const apiKey = typeof config['ai.apiKey'] === 'string' ? config['ai.apiKey'] : '';
    delete config['ai.apiKey'];
    config.aiApiKeySet = Boolean(apiKey);
    config.aiApiKeyMasked = apiKey ? maskSecret(apiKey) : '';
    ok(res, config); return true;
  }
  if (route === '/admin/api/config' && req.method === 'POST') {
    const form = await readBody(req, 32768); mutation(req, form);
    const config = {
      name: rebrand(text(form.name, 200, '应用名称', true)), description: rebrand(text(form.description, 20000, '应用简介')),
      website: safeUrl(text(form.website, 2048, '官网')), logo: safeUrl(text(form.logo, 2048, 'Logo')),
      mail: text(form.mail, 320, '联系邮箱'), version: text(form.version, 128, '版本名称', true),
      versionCode: String(Number(form.versionCode)), versionIntro: text(form.versionIntro, 20000, '更新说明'),
      androidUrl: safeUrl(text(form.androidUrl, 2048, '下载地址')),
      aboutYunshuWebsite: safeUrl(text(form.website, 2048, '官网')), aboutYunshuWebsiteShow: '1'
    };
    if (form.mail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.mail)) throw new HttpError(400, '邮箱格式无效');
    if (!/^[1-9]\d{0,8}$/.test(config.versionCode)) throw new HttpError(400, '版本号必须是正整数');
    if (config.androidUrl && !config.androidUrl.startsWith('https://')) throw new HttpError(400, 'Android 下载地址必须使用 HTTPS');
    await db.transaction(async (tx) => {
      for (const [key, value] of Object.entries(config)) await tx.run('INSERT INTO app_settings(setting_key, value, updated_at) VALUES(?, ?, ?) ' +
        'ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)', [key, value, Date.now()]);
    }); ok(res, null); return true;
  }
  if (route === '/admin/api/integrations' && req.method === 'GET') {
    const settings = await resolveAiSettings(env, db);
    const usage = await db.get('SELECT COUNT(*) AS total, ' +
      "SUM(outcome = 'ok') AS ok, SUM(created_at > ?) AS recent FROM edu_ai_log", [Date.now() - 7 * 86400_000]);
    ok(res, {
      ai: {
        configured: settings.configured, source: settings.source, baseUrl: settings.baseUrl,
        model: settings.model, timeoutMs: settings.timeoutMs, maxInputBytes: settings.maxInputBytes,
        apiKeySet: Boolean(settings.apiKey), apiKeyMasked: settings.apiKey ? maskSecret(settings.apiKey) : ''
      },
      usage: { total: usage?.total || 0, ok: usage?.ok || 0, recent: usage?.recent || 0 }
    }); return true;
  }
  if (route === '/admin/api/integrations' && req.method === 'POST') {
    const form = await readBody(req, 8192); mutation(req, form);
    const current = await resolveAiSettings(env, db);
    const baseUrl = text(form.baseUrl, 2048, 'AI 服务地址');
    if (baseUrl) {
      const parsed = safeUrl(baseUrl);
      if (!parsed.startsWith('https://')) throw new HttpError(400, 'AI 服务地址必须使用 HTTPS');
    }
    const model = text(form.model, 200, 'AI 模型');
    const timeoutMs = Number(form.timeoutMs || 60000);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10_000 || timeoutMs > 120_000) throw new HttpError(400, '超时须为 10 至 120 秒');
    const maxInputBytes = Number(form.maxInputBytes || 256 * 1024);
    if (!Number.isSafeInteger(maxInputBytes) || maxInputBytes < 32 * 1024 || maxInputBytes > 1024 * 1024) {
      throw new HttpError(400, '输入上限须为 32 KiB 至 1 MiB');
    }
    // 密钥留空表示保持原值；只有显式清除才删除，避免误清导致解析不可用。
    const submittedKey = typeof form.apiKey === 'string' ? form.apiKey.trim() : '';
    const clearKey = String(form.clearApiKey || '') === '1';
    let apiKey = current.apiKey;
    if (clearKey) apiKey = '';
    else if (submittedKey) apiKey = text(submittedKey, 1024, 'AI 密钥');
    const enabled = String(form.enabled ?? '1') === '1';
    const rows = {
      'ai.baseUrl': baseUrl, 'ai.model': model, 'ai.timeoutMs': String(timeoutMs),
      'ai.maxInputBytes': String(maxInputBytes), 'ai.enabled': enabled ? '1' : '0', 'ai.apiKey': apiKey
    };
    await db.transaction(async (tx) => {
      for (const [key, value] of Object.entries(rows)) await tx.run('INSERT INTO app_settings(setting_key, value, updated_at) VALUES(?, ?, ?) ' +
        'ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)', [key, value, Date.now()]);
    });
    ok(res, { configured: Boolean(apiKey && model) && enabled }); return true;
  }
  throw new HttpError(404, '管理接口不存在');
}

module.exports = { handleAdmin, administrator };
