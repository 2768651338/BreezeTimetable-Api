'use strict';

const { hashPassword, verifyPasswordAsync, newToken } = require('./auth');
const { tokenHash, importSchema } = require('./db');
const { HttpError, text, readBody, ok } = require('./http');
const { rebrand } = require('./brand');
const { encodeSetting, decodeSettings } = require('./setting-secrets');
const { resolveAiSettings, resolveSmsSettings, resolveUniVerifySettings, resolvePushSettings, resolveMailSettings, UNIVERIFY_PROTOCOL_URLS } = require('./integrations');
const { resolveCampusSettings } = require('./campus-auth');
const { SMS_PROVIDERS, SMS_PROVIDER_URLS, deliverSmsCode } = require('./sms');
const { MAIL_PROVIDERS, mailAddress, sendMail, buildCodeMail, mailCode } = require('./mail');

/** 密钥只展示首尾少量字符，任何响应都不回显明文。 */
function maskSecret(secret) {
  const value = String(secret);
  if (value.length <= 8) return '*'.repeat(value.length);
  return value.slice(0, 3) + '*'.repeat(Math.min(12, value.length - 6)) + value.slice(-4);
}

function adminCookie(req) {
  const cookie = req.headers.cookie?.split(';').map((value) => value.trim())
    .find((value) => value.startsWith('breeze_admin='));
  return cookie?.slice('breeze_admin='.length);
}

function adminToken(req) {
  return adminCookie(req) ?? req.headers['x-admin-token'];
}

function csrfFor(token) {
  return tokenHash('admin-csrf:' + token);
}

function setAdminCookie(res, token, maxAge, env) {
  const secure = env.NODE_ENV === 'production' || env.ADMIN_URL?.startsWith('https://');
  res.setHeader('Set-Cookie', `breeze_admin=${token}; Path=/admin/api/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`);
}

async function administrator(db, req) {
  const token = adminToken(req);
  if (typeof token !== 'string' || token.length > 128) return null;
  return db.get('SELECT a.id, a.name, a.password_hash, a.must_change_password, a.role FROM admin_sessions s JOIN admins a ON a.id = s.admin_id ' +
    'WHERE s.token_hash = ? AND s.expires_at > ?', [tokenHash(token), Date.now()]);
}

function mutation(req, form) {
  const token = adminToken(req);
  const expected = adminCookie(req) === undefined ? token : csrfFor(token);
  if (form.csrf !== expected) throw new HttpError(403, '管理请求校验失败，请刷新后重试');
}

const selfService = new Set(['POST /admin/api/password', 'POST /admin/api/logout']);
const readOnly = new Set(['GET /admin/api/overview']);
const operations = new Set([
  'GET /admin/api/users', 'POST /admin/api/users/update', 'POST /admin/api/sessions/revoke',
  'GET /admin/api/backups', 'GET /admin/api/shares', 'POST /admin/api/shares/revoke'
]);
const integrations = new Set([
  'GET /admin/api/integrations', 'POST /admin/api/integrations',
  'POST /admin/api/integrations/sms/test', 'POST /admin/api/integrations/mail/test'
]);

function hasAdminPermission(role, action) {
  return selfService.has(action) || role === 'owner' ||
    (['viewer', 'operator', 'integrations'].includes(role) && readOnly.has(action)) ||
    (role === 'operator' && operations.has(action)) ||
    (role === 'integrations' && integrations.has(action));
}

function checkAdminOrigin(req, env) {
  const origin = req.headers.origin;
  const fetchSite = req.headers['sec-fetch-site'];
  if (fetchSite && fetchSite !== 'same-origin') {
    throw new HttpError(403, '管理请求必须来自后台页面');
  }
  if (origin === undefined) return;
  const allowedOrigin = env.ADMIN_URL
    ? new URL(env.ADMIN_URL).origin
    : req.headers.host && `http://${req.headers.host}`;
  if (origin !== allowedOrigin) throw new HttpError(403, '管理请求必须来自后台页面');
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
  let actorId = null;
  let targetUserId = null;
  let targetAdminId = null;
  if (req.method === 'POST') {
    const startedAt = Date.now();
    res.once('finish', () => {
      console.info('admin.request', JSON.stringify({
        at: new Date().toISOString(), requestId: res.getHeader('X-Request-ID'), action: route, actorId, targetUserId, targetAdminId,
        status: res.statusCode, durationMs: Date.now() - startedAt
      }));
    });
    checkAdminOrigin(req, env);
  }
  if (route === '/admin/api/login' && req.method === 'POST') {
    const form = await readBody(req, 16384);
    const name = text(form.name, 100, '管理员账号', true);
    const password = typeof form.password === 'string' ? form.password : '';
    if (password.length > 1024) throw new HttpError(403, '管理员账号或密码错误');
    const session = await db.transaction(async (tx) => {
      const admin = await tx.get('SELECT * FROM admins WHERE name = ? FOR UPDATE', [name]);
      if (!admin || !(await verifyPasswordAsync(password, admin.password_hash))) throw new HttpError(403, '管理员账号或密码错误');
      const token = newToken();
      await tx.run('DELETE FROM admin_sessions WHERE admin_id = ? AND expires_at <= ?', [admin.id, Date.now()]);
      await tx.run('INSERT INTO admin_sessions(token_hash, admin_id, expires_at, created_at) VALUES(?, ?, ?, ?)',
        [tokenHash(token), admin.id, Date.now() + 8 * 3600000, Date.now()]);
      return { actorId: admin.id, token, name: admin.name, role: admin.role, mustChangePassword: Boolean(admin.must_change_password), expiresIn: 28800 };
    });
    const { actorId: authenticatedId, ...response } = session;
    actorId = authenticatedId;
    if (form.sessionMode === 'cookie') {
      const { token, ...profile } = response;
      res.setHeader('Cache-Control', 'no-store');
      setAdminCookie(res, token, response.expiresIn, env);
      ok(res, { ...profile, csrf: csrfFor(token) }); return true;
    }
    ok(res, response); return true;
  }
  if (!['GET', 'POST'].includes(req.method)) throw new HttpError(405, '请求方法不支持');
  const admin = await administrator(db, req);
  if (!admin) throw new HttpError(401, '管理登录已失效，请重新登录');
  actorId = admin.id;
  if (route === '/admin/api/session' && req.method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    ok(res, { name: admin.name, role: admin.role, mustChangePassword: Boolean(admin.must_change_password), csrf: csrfFor(adminToken(req)) });
    return true;
  }
  if (admin.must_change_password && route !== '/admin/api/password' && route !== '/admin/api/logout') {
    throw new HttpError(403, '请先修改管理员初始密码，再继续使用管理后台', 428);
  }
  if (!hasAdminPermission(admin.role, `${req.method} ${route}`)) {
    throw new HttpError(403, '当前管理员没有此操作权限');
  }
  if (route === '/admin/api/admins/create' && req.method === 'POST') {
    const form = await readBody(req, 32768);
    mutation(req, form);
    const name = typeof form.name === 'string' ? form.name.trim() : '';
    const { role, initialPassword, currentPassword } = form;
    if (!/^[a-zA-Z0-9_.-]{3,64}$/.test(name) || !['viewer', 'operator', 'integrations'].includes(role)) {
      throw new HttpError(400, '管理员账号或角色无效');
    }
    if (typeof initialPassword !== 'string' || initialPassword.trim().length < 16 || initialPassword.length > 1024 || initialPassword === currentPassword) {
      throw new HttpError(400, '初始密码须至少 16 个字符且不同于当前管理员密码');
    }
    if (typeof currentPassword !== 'string' || !currentPassword || currentPassword.length > 1024 || !(await verifyPasswordAsync(currentPassword, admin.password_hash))) {
      throw new HttpError(403, '当前管理员密码错误');
    }
    try {
      const result = await db.run('INSERT INTO admins(name, password_hash, must_change_password, role, created_at) VALUES (?, ?, 1, ?, ?)',
        [name, hashPassword(initialPassword), role, Date.now()]);
      targetAdminId = result.insertId;
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') throw new HttpError(409, '管理员账号已存在');
      throw error;
    }
    ok(res, { id: targetAdminId, name, role, mustChangePassword: true });
    return true;
  }
  if (route === '/admin/api/password' && req.method === 'POST') {
    const form = await readBody(req, 32768); mutation(req, form);
    const currentPassword = typeof form.currentPassword === 'string' ? form.currentPassword : '';
    const newPassword = typeof form.newPassword === 'string' ? form.newPassword : '';
    const confirmPassword = typeof form.confirmPassword === 'string' ? form.confirmPassword : '';
    if (currentPassword.length > 1024 || !(await verifyPasswordAsync(currentPassword, admin.password_hash))) throw new HttpError(403, '当前密码错误');
    if (newPassword.length < 8 || newPassword.length > 1024) throw new HttpError(400, '新密码长度须为 8 至 1024 个字符');
    if (newPassword !== confirmPassword) throw new HttpError(400, '两次输入的新密码不一致');
    if (newPassword === currentPassword) throw new HttpError(400, '新密码不能与当前密码相同');
    if (newPassword === '123456') throw new HttpError(400, '不能继续使用默认管理员密码');
    const currentTokenHash = tokenHash(adminToken(req));
    await db.transaction(async (tx) => {
      const current = await tx.get('SELECT password_hash FROM admins WHERE id = ? FOR UPDATE', [admin.id]);
      if (!await tx.get('SELECT token_hash FROM admin_sessions WHERE admin_id = ? AND token_hash = ? AND expires_at > ?', [admin.id, currentTokenHash, Date.now()])) {
        throw new HttpError(401, '管理登录已失效，请重新登录');
      }
      if (!current || !(await verifyPasswordAsync(currentPassword, current.password_hash))) throw new HttpError(403, '当前密码错误');
      await tx.run('UPDATE admins SET password_hash = ?, must_change_password = 0 WHERE id = ?', [hashPassword(newPassword), admin.id]);
      await tx.run('DELETE FROM admin_sessions WHERE admin_id = ? AND token_hash <> ?', [admin.id, currentTokenHash]);
    });
    console.log('管理员 ID=' + admin.id + ' 已更新密码，其他会话已撤销');
    ok(res, { message: '管理员密码已更新' }); return true;
  }
  if (route === '/admin/api/logout' && req.method === 'POST') {
    const form = await readBody(req, 16384); mutation(req, form);
    await db.run('DELETE FROM admin_sessions WHERE token_hash = ?', [tokenHash(adminToken(req))]);
    setAdminCookie(res, '', 0, env);
    ok(res, null); return true;
  }
  if (route === '/admin/api/data/refresh' && req.method === 'POST') {
    if (env.DB_SCHEMA_MANAGED === '1') throw new HttpError(403, '请使用数据库维护账号执行结构迁移');
    const form = await readBody(req, 16384); mutation(req, form);
    // 与 /admin/api/password 同一套服务端密码校验：只比对 scrypt 哈希，任何响应与日志都不携带密码。
    const password = typeof form.password === 'string' ? form.password : '';
    if (password.length > 1024 || !(await verifyPasswordAsync(password, admin.password_hash))) {
      console.error('[' + new Date().toISOString() + '] 管理员 ' + admin.name + ' 刷新数据表被拒绝：密码校验未通过');
      throw new HttpError(403, '管理员密码错误，未执行数据表刷新');
    }
    const startedAt = Date.now();
    // 与命令行初始化共用 importSchema，脚本只有 CREATE TABLE IF NOT EXISTS，不会清空或改写业务数据。
    try {
      await db.withLock('schema-upgrade', async () => { await importSchema(env); });
    } catch (error) {
      // 失败时只回传可操作的提示，具体错误码留在服务端日志，避免把库结构细节透给前端。
      console.error('[' + new Date().toISOString() + '] 管理员 ' + admin.name + ' 刷新数据表失败：' +
        (error?.code || error?.name || 'Error') + '，耗时 ' + (Date.now() - startedAt) + 'ms');
      throw new HttpError(500, '数据表刷新失败，请查看服务端日志后重试');
    }
    const tables = await db.get("SELECT COUNT(*) AS count FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name NOT IN ('schema_versions', 'code_send_reservations')");
    const elapsedMs = Date.now() - startedAt;
    console.log('[' + new Date().toISOString() + '] 管理员 ' + admin.name + ' 刷新数据表：已重新导入 ' +
      (tables?.count || 0) + ' 张表，耗时 ' + elapsedMs + 'ms');
    ok(res, { message: '数据表已重新导入', tables: tables?.count || 0, elapsedMs }); return true;
  }
  if (route === '/admin/api/overview' && req.method === 'GET') {
    const row = await db.get('SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM timetables) AS backups, ' +
      '(SELECT COUNT(*) FROM shares) AS shares, (SELECT COUNT(*) FROM sessions) AS sessions, ' +
      '(SELECT COUNT(*) FROM sessions WHERE expires_at > ?) AS activeSessions', [Date.now()]);
    const [ai, sms, univerify, campus, push, mail] = await Promise.all([
      resolveAiSettings(env, db), resolveSmsSettings(env, db), resolveUniVerifySettings(env, db),
      resolveCampusSettings(env, db), resolvePushSettings(env, db), resolveMailSettings(env, db)
    ]);
    ok(res, {
      ...row,
      integrations: {
        sms: sms.configured, ai: ai.configured, uniVerify: univerify.configured,
        campus: campus.configured, push: push.configured, mail: mail.configured
      },
      administrator: admin.name,
      schemaManaged: env.DB_SCHEMA_MANAGED === '1'
    }); return true;
  }
  if (route === '/admin/api/users' && req.method === 'GET') {
    const query = text(url.searchParams.get('q') || '', 100, '搜索内容');
    const page = Math.max(1, Number(url.searchParams.get('page') || 1)); const size = 30;
    if (!Number.isSafeInteger(page) || !Number.isSafeInteger((page - 1) * size)) throw new HttpError(400, '页码无效');
    const cursor = url.searchParams.get('before');
    const cursorMode = cursor !== null;
    if (cursorMode && cursor !== '' && (!/^[1-9]\d{0,9}$/.test(cursor) || Number(cursor) > 4294967295)) {
      throw new HttpError(400, '用户分页位置无效');
    }
    const search = query ? "(u.name LIKE ? ESCAPE '!' OR u.id = ?)" : '';
    const escaped = '%' + query.replace(/[!%_]/g, '!$&') + '%';
    const numericId = /^[1-9]\d{0,9}$/.test(query) && Number(query) <= 4294967295 ? Number(query) : null;
    const args = query ? [escaped, numericId] : [];
    const conditions = [search, cursor ? 'u.id < ?' : ''].filter(Boolean);
    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    const rows = await db.all('SELECT u.id, u.name, u.phone, u.disabled, u.created_at, ' +
      '(SELECT updated_at FROM timetables WHERE uid = u.id) AS backup_at, ' +
      '(SELECT COUNT(*) FROM sessions WHERE uid = u.id AND expires_at > ?) AS sessions, ' +
      "EXISTS(SELECT 1 FROM push_bindings WHERE uid = u.id AND app_type = 'timetable') AS push_bound " +
      'FROM users u ' + where + ' ORDER BY u.id DESC LIMIT ?' + (cursorMode ? '' : ' OFFSET ?'),
    [Date.now(), ...args, ...(cursor ? [Number(cursor)] : []), ...(cursorMode ? [size + 1] : [size, (page - 1) * size])]);
    if (cursorMode) {
      ok(res, { rows: rows.slice(0, size), next: rows.length > size ? rows[size - 1].id : null }); return true;
    }
    const total = (await db.get('SELECT COUNT(*) AS count FROM users u ' + where, args)).count;
    ok(res, { rows, total, page, pageSize: size }); return true;
  }
  if (route === '/admin/api/users/update' && req.method === 'POST') {
    const form = await readBody(req, 16384); mutation(req, form);
    const uid = Number(form.uid);
    if (!Number.isSafeInteger(uid) || uid < 1 || !['0', '1'].includes(form.disabled)) throw new HttpError(400, '用户或状态无效');
    targetUserId = uid;
    const password = form.password;
    if (typeof password !== 'string' || !password || password.length > 1024 || !(await verifyPasswordAsync(password, admin.password_hash))) {
      throw new HttpError(403, '管理员密码校验失败，账号状态未更新');
    }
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
    targetUserId = uid;
    await db.transaction(async (tx) => {
      await tx.get('SELECT id FROM users WHERE id = ? FOR UPDATE', [uid]);
      await tx.run('DELETE FROM sessions WHERE uid = ?', [uid]);
    }); ok(res, null); return true;
  }
  if (route === '/admin/api/backups' && req.method === 'GET') {
    const before = url.searchParams.get('before');
    const uid = url.searchParams.get('uid');
    const paged = before !== null || uid !== null;
    if (paged && (!/^\d{1,16}$/.test(before || '') || !/^\d{1,10}$/.test(uid || '') || !Number.isSafeInteger(Number(before)))) {
      throw new HttpError(400, '备份分页位置无效');
    }
    const rows = await db.all('SELECT u.id AS uid, u.name, OCTET_LENGTH(t.payload) AS bytes, t.updated_at ' +
      'FROM timetables t JOIN users u ON u.id = t.uid ' +
      (paged ? 'WHERE t.updated_at < ? OR (t.updated_at = ? AND t.uid < ?) ' : '') +
      'ORDER BY t.updated_at DESC, t.uid DESC LIMIT 51', paged ? [Number(before), Number(before), Number(uid)] : []);
    const last = rows.length > 50 ? rows[49] : null;
    ok(res, { rows: rows.slice(0, 50), next: last ? { before: last.updated_at, uid: last.uid } : null }); return true;
  }
  if (route === '/admin/api/shares' && req.method === 'GET') {
    const before = url.searchParams.get('before');
    const code = url.searchParams.get('code');
    const paged = before !== null || code !== null;
    if (paged && (!/^\d{1,16}$/.test(before || '') || !/^(?:[A-Fa-f0-9]{6}|[A-Fa-f0-9]{32})$/.test(code || '') || !Number.isSafeInteger(Number(before)))) {
      throw new HttpError(400, '分享分页位置无效');
    }
    const rows = await db.all('SELECT s.code, u.name, s.created_at, s.expires_at, OCTET_LENGTH(s.payload) AS bytes ' +
      'FROM shares s LEFT JOIN users u ON u.id = s.uid ' +
      (paged ? 'WHERE s.created_at < ? OR (s.created_at = ? AND s.code < ?) ' : '') +
      'ORDER BY s.created_at DESC, s.code DESC LIMIT 51', paged ? [Number(before), Number(before), code] : []);
    const last = rows.length > 50 ? rows[49] : null;
    ok(res, { rows: rows.slice(0, 50), next: last ? { before: last.created_at, code: last.code } : null }); return true;
  }
  if (route === '/admin/api/shares/revoke' && req.method === 'POST') {
    const form = await readBody(req, 16384); mutation(req, form);
    const code = text(form.code, 32, '分享口令', true);
    if (!(await db.run('DELETE FROM shares WHERE code = ?', [code])).affectedRows) throw new HttpError(404, '分享口令不存在');
    ok(res, null); return true;
  }
  if (route === '/admin/api/config' && req.method === 'GET') {
    const keys = [
      'name', 'description', 'website', 'logo', 'mail', 'version', 'versionCode', 'versionIntro', 'androidUrl',
      'aboutYunshuWebsite', 'aboutYunshuWebsiteShow', 'aboutSchoolWebsite', 'aboutSchoolWebsiteShow',
      'aboutSocialLinks', 'aboutPartners', 'aboutRecordNumber', 'aboutRecordNumberShow',
      'aboutCopyright', 'aboutCopyrightShow', 'aboutPoliceRecordNumber', 'aboutPoliceRecordNumberShow',
      'aboutAlgorithmRecordNumber', 'aboutAlgorithmRecordNumberShow', 'ai.apiKey'
    ];
    const rows = await db.all(`SELECT setting_key, value FROM app_settings WHERE setting_key IN (${keys.map(() => '?').join(', ')})`, keys);
    const config = decodeSettings(env, rows);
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
    const aboutDisplay = {};
    for (const [key, label, limit] of [
      ['aboutRecordNumber', '备案号', 200],
      ['aboutCopyright', '版权文案', 500]
    ]) {
      const showKey = `${key}Show`;
      // 旧版管理页不会提交这些字段，保留已保存的声明。
      if (!Object.hasOwn(form, key) && !Object.hasOwn(form, showKey)) continue;
      const value = text(form[key], limit * 3, label);
      if (value.length > limit) throw new HttpError(400, `${label}最多 ${limit} 个字符`);
      if (!['0', '1'].includes(form[showKey])) throw new HttpError(400, `${label}显示设置无效`);
      config[key] = value;
      config[showKey] = form[showKey];
      aboutDisplay[key] = !value ? 'empty' : config[showKey] === '1' ? 'visible' : 'hidden';
    }
    if (form.mail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.mail)) throw new HttpError(400, '邮箱格式无效');
    if (!/^[1-9]\d{0,8}$/.test(config.versionCode)) throw new HttpError(400, '版本号必须是正整数');
    if (config.androidUrl && !config.androidUrl.startsWith('https://')) throw new HttpError(400, 'Android 下载地址必须使用 HTTPS');
    await db.transaction(async (tx) => {
      for (const [key, value] of Object.entries(config)) await tx.run('INSERT INTO app_settings(setting_key, value, updated_at) VALUES(?, ?, ?) ' +
        'ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)', [key, value, Date.now()]);
    });
    if (Object.keys(aboutDisplay).length) console.info(`[${new Date().toISOString()}] admin.about.save`, { adminId: admin.id, ...aboutDisplay });
    ok(res, null); return true;
  }
  if (route === '/admin/api/integrations' && req.method === 'GET') {
    const settings = await resolveAiSettings(env, db);
    const [sms, univerify, campus, push, mail] = await Promise.all([
      resolveSmsSettings(env, db), resolveUniVerifySettings(env, db), resolveCampusSettings(env, db),
      resolvePushSettings(env, db), resolveMailSettings(env, db)
    ]);
    const usage = await db.get('SELECT COUNT(*) AS total, ' +
      "SUM(outcome = 'ok') AS ok, SUM(created_at > ?) AS recent FROM edu_ai_log", [Date.now() - 7 * 86400_000]);
    ok(res, {
      ai: {
        configured: settings.configured, source: settings.source, baseUrl: settings.baseUrl,
        model: settings.model, timeoutMs: settings.timeoutMs, maxInputBytes: settings.maxInputBytes,
        apiKeySet: Boolean(settings.apiKey), apiKeyMasked: settings.apiKey ? maskSecret(settings.apiKey) : ''
      },
      // 所有密钥字段只回「是否已设置」与掩码，明文永不回传。
      sms: {
        configured: sms.configured, source: sms.source, provider: sms.provider, baseUrl: sms.baseUrl,
        appId: sms.appId, appKey: sms.appKey, signName: sms.signName, templateId: sms.templateId,
        templateParam: sms.templateParam, codeLength: sms.codeLength, ttlMs: sms.ttlMs,
        resendSeconds: sms.resendSeconds, timeoutMs: sms.timeoutMs, enabled: sms.enabled,
        appSecretSet: Boolean(sms.appSecret), appSecretMasked: sms.appSecret ? maskSecret(sms.appSecret) : '',
        // 切换服务商时前端用它自动填地址；custom 为空，仍需手填。
        providerUrls: SMS_PROVIDER_URLS
      },
      uniVerify: {
        configured: univerify.configured, source: univerify.source, protocol: univerify.protocol,
        verifyUrl: univerify.verifyUrl,
        // 同上：切换协议时自动填地址，gateway 为空。
        protocolUrls: UNIVERIFY_PROTOCOL_URLS,
        appId: univerify.appId, appKey: univerify.appKey, enabled: univerify.enabled,
        appSecretSet: Boolean(univerify.appSecret),
        appSecretMasked: univerify.appSecret ? maskSecret(univerify.appSecret) : ''
      },
      campus: { configured: campus.configured, source: campus.source, enabled: campus.enabled },
      push: {
        configured: push.configured, source: push.source, appId: push.appId, appKey: push.appKey, enabled: push.enabled,
        masterSecretSet: Boolean(push.masterSecret),
        masterSecretMasked: push.masterSecret ? maskSecret(push.masterSecret) : ''
      },
      mail: {
        configured: mail.configured, source: mail.source, provider: mail.provider, host: mail.host,
        port: mail.port, secure: mail.secure, username: mail.username, from: mail.from, fromName: mail.fromName,
        baseUrl: mail.baseUrl, ttlMs: mail.ttlMs, resendSeconds: mail.resendSeconds,
        timeoutMs: mail.timeoutMs, codeLength: mail.codeLength, enabled: mail.enabled,
        passwordSet: Boolean(mail.password), passwordMasked: mail.password ? maskSecret(mail.password) : ''
      },
      usage: { total: usage?.total || 0, ok: usage?.ok || 0, recent: usage?.recent || 0 }
    }); return true;
  }
  if (route === '/admin/api/integrations' && req.method === 'POST') {
    const form = await readBody(req, 8192); mutation(req, form);
    // 分段保存：form.section 为空时按老客户端的 AI 表单处理，保持接口向后兼容。
    const section = text(form.section || 'ai', 32, '配置分段') || 'ai';
    // 非 AI 分段共用「保存 → 确认」一条路径。此前每个分支存完就 return true 却没写响应，
    // Node 发出 200 + 空 body，前端 response.json() 解析空串直接抛 Unexpected end of JSON input。
    // 用映射而不是五个 if，新增分段不可能再漏掉响应。
    const savers = {
      sms: saveSmsSettings, uniVerify: saveUniVerifySettings, campus: saveCampusSettings,
      push: savePushSettings, mail: saveMailSettings
    };
    if (Object.hasOwn(savers, section)) {
      await savers[section](db, env, form, admin.id);
      ok(res, { section, saved: true }); return true;
    }
    if (section !== 'ai') throw new HttpError(400, '配置分段无效');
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
    const enabled = String(form.enabled ?? '1') === '1';
    const rows = {
      'ai.baseUrl': baseUrl, 'ai.model': model, 'ai.timeoutMs': String(timeoutMs),
      'ai.maxInputBytes': String(maxInputBytes), 'ai.enabled': enabled ? '1' : '0'
    };
    if (!clearKey && submittedKey) rows['ai.apiKey'] = encodeSetting(env, 'ai.apiKey', text(submittedKey, 1024, 'AI 密钥'));
    await db.transaction(async (tx) => {
      if (clearKey) await tx.run('DELETE FROM app_settings WHERE setting_key = ?', ['ai.apiKey']);
      for (const [key, value] of Object.entries(rows)) await tx.run('INSERT INTO app_settings(setting_key, value, updated_at) VALUES(?, ?, ?) ' +
        'ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)', [key, value, Date.now()]);
    });
    const { configured } = await resolveAiSettings(env, db);
    ok(res, { configured }); return true;
  }
  // ---- 分段设置的联通性测试：直接打真实服务，只回报成功与否，不回显任何密钥 ----
  if (route === '/admin/api/integrations/sms/test' && req.method === 'POST') {
    const form = await readBody(req, 8192); mutation(req, form);
    const phone = text(form.phone, 32, '测试手机号');
    if (!/^1\d{10}$/.test(phone)) throw new HttpError(400, '手机号格式无效');
    const settings = await resolveSmsSettings(env, db);
    if (!settings.configured) throw new HttpError(400, '短信服务尚未配置完整，无法测试');
    await deliverSmsCode(phone, settings);
    ok(res, { provider: settings.provider, codeLength: settings.codeLength }); return true;
  }
  if (route === '/admin/api/integrations/mail/test' && req.method === 'POST') {
    const form = await readBody(req, 8192); mutation(req, form);
    const address = mailAddress(form.email);
    if (!address) throw new HttpError(400, '邮箱格式无效');
    const settings = await resolveMailSettings(env, db);
    if (!settings.configured) throw new HttpError(400, '邮箱服务尚未配置完整，无法测试');
    const code = mailCode(settings.codeLength);
    const mail = buildCodeMail(code, settings.ttlMs);
    await sendMail(settings, { to: address, subject: `[测试] ${mail.subject}`, text: mail.text });
    ok(res, { provider: settings.provider, from: settings.from }); return true;
  }
  throw new HttpError(404, '管理接口不存在');
}

/** 一次写多行 app_settings；所有分段共用。 */
async function persistSettings(db, rows) {
  await db.transaction(async (tx) => {
    for (const [key, value] of Object.entries(rows)) {
      await tx.run('INSERT INTO app_settings(setting_key, value, updated_at) VALUES(?, ?, ?) ' +
        'ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)', [key, value, Date.now()]);
    }
  });
}

/** 布尔表单一律用 '1'/'0' 落库，避免出现 'true' 这种读回时判断不一致的值。 */
function flag(form, key, fallback) {
  const raw = form[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  return String(raw) === '1' || String(raw) === 'true';
}

/** 密钥留空表示保持原值；clearSecret=1 才清除。 */
function updateSecret(env, rows, key, form, field) {
  if (String(form[`clear_${field}`] || form.clearSecret || '') === '1') {
    rows[key] = '';
  } else if (typeof form[field] === 'string' && form[field].trim()) {
    rows[key] = encodeSetting(env, key, text(form[field], 1024, '集成凭据'));
  }
}

function httpsOnly(value, label) {
  if (!value) return '';
  const parsed = safeUrl(value);
  if (!parsed.startsWith('https://')) throw new HttpError(400, `${label}必须使用 HTTPS`);
  return parsed;
}

function boundedInt(value, fallback, min, max, label) {
  const parsed = Number(value || fallback);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new HttpError(400, label);
  return parsed;
}

const SMS_PROVIDER_FIELDS = {
  luosimao: ['templateParam'],
  submail: ['appId', 'templateParam'],
  aliyun: ['appKey', 'signName', 'templateId'],
  unicloud: ['templateId'],
  custom: ['signName', 'templateParam']
};
const SMS_FIELD_RULES = {
  appId: [200, '短信 AppID'],
  appKey: [200, '短信 AppKey'],
  signName: [100, '短信签名'],
  templateId: [100, '短信模板 ID'],
  templateParam: [4000, '短信模板参数']
};

async function saveSmsSettings(db, env, form, adminId) {
  const audit = { adminId, provider: 'unknown' };
  try {
    const provider = text(form.provider, 32, '短信服务商') || 'luosimao';
    if (!SMS_PROVIDERS.includes(provider)) throw new HttpError(400, '短信服务商无效');
    audit.provider = provider;
    const rows = {
      'sms.provider': provider,
      'sms.baseUrl': httpsOnly(text(form.baseUrl, 2048, '短信接口地址'), '短信接口地址'),
      'sms.codeLength': String(boundedInt(form.codeLength, 6, 4, 8, '验证码位数须为 4 至 8')),
      'sms.ttlMs': String(boundedInt(form.ttlMs, 5 * 60_000, 60_000, 30 * 60_000, '验证码有效期须为 1 至 30 分钟')),
      'sms.resendSeconds': String(boundedInt(form.resendSeconds, 60, 10, 600, '重发间隔须为 10 至 600 秒')),
      'sms.timeoutMs': String(boundedInt(form.timeoutMs, 15_000, 3_000, 60_000, '超时须为 3 至 60 秒')),
      'sms.enabled': flag(form, 'enabled', true) ? '1' : '0'
    };
    // 仅校验并更新当前服务商提交的专属字段；隐藏或省略的字段保留原值。
    for (const field of SMS_PROVIDER_FIELDS[provider]) {
      if (!Object.hasOwn(form, field)) continue;
      const [limit, label] = SMS_FIELD_RULES[field];
      const value = text(form[field], limit, label);
      if (field === 'templateParam' && value && !value.includes('{code}')) {
        throw new HttpError(400, '短信模板须包含 {code} 占位符');
      }
      rows[`sms.${field}`] = value;
    }
    updateSecret(env, rows, 'sms.appSecret', form, 'appSecret');
    await persistSettings(db, rows);
  } catch (error) {
    console.warn(`[${new Date().toISOString()}] admin.sms.save`, { ...audit, outcome: 'failed', status: error instanceof HttpError ? error.status : 500 });
    throw error;
  }
  console.info(`[${new Date().toISOString()}] admin.sms.save`, { ...audit, outcome: 'saved' });
}

async function saveUniVerifySettings(db, env, form) {
  const verifyUrl = httpsOnly(text(form.verifyUrl, 2048, '一键登录地址'), '一键登录地址');
  const protocol = text(form.protocol, 32, '一键登录协议') === 'unicloud' ? 'unicloud' : 'gateway';
  const rows = {
    'univerify.protocol': protocol,
    'univerify.verifyUrl': verifyUrl,
    'univerify.appId': text(form.appId, 200, '一键登录 AppID'),
    'univerify.appKey': text(form.appKey, 200, '一键登录 AppKey'),
    'univerify.enabled': flag(form, 'enabled', true) ? '1' : '0'
  };
  updateSecret(env, rows, 'univerify.appSecret', form, 'appSecret');
  await persistSettings(db, rows);
}

async function saveCampusSettings(db, _env, form, adminId) {
  if (!['0', '1', 'true', 'false'].includes(form.enabled)) {
    console.warn(`[${new Date().toISOString()}] admin.campus.save`, { adminId, outcome: 'failed', status: 400 });
    throw new HttpError(400, '云枢校园入口开关无效');
  }
  const enabled = flag(form, 'enabled', true);
  try {
    await persistSettings(db, { 'campus.enabled': enabled ? '1' : '0' });
  } catch (error) {
    console.warn(`[${new Date().toISOString()}] admin.campus.save`, { adminId, enabled, outcome: 'failed', status: 500 });
    throw error;
  }
  console.info(`[${new Date().toISOString()}] admin.campus.save`, { adminId, enabled, outcome: 'saved' });
}

async function savePushSettings(db, env, form) {
  const rows = {
    'push.appId': text(form.appId, 200, '推送 AppID'),
    'push.appKey': text(form.appKey, 200, '推送 AppKey'),
    'push.enabled': flag(form, 'enabled', true) ? '1' : '0'
  };
  updateSecret(env, rows, 'push.masterSecret', form, 'masterSecret');
  await persistSettings(db, rows);
}

async function saveMailSettings(db, env, form) {
  const provider = text(form.provider, 32, '邮件服务商') || 'smtp';
  if (!MAIL_PROVIDERS.includes(provider)) throw new HttpError(400, '邮件服务商无效');
  const host = text(form.host, 255, '邮件服务器地址');
  if (host && !/^[A-Za-z0-9.-]+$/.test(host)) throw new HttpError(400, '邮件服务器地址无效');
  const from = mailAddress(form.from || '');
  if (form.from && !from) throw new HttpError(400, '发件邮箱格式无效');
  const rows = {
    'mail.provider': provider,
    'mail.host': host,
    'mail.port': String(boundedInt(form.port, provider === 'smtp' ? 465 : 587, 1, 65535, '端口须为 1 至 65535')),
    'mail.secure': flag(form, 'secure', true) ? '1' : '0',
    'mail.username': text(form.username, 320, '邮箱账号'),
    'mail.from': from,
    'mail.fromName': text(form.fromName, 100, '发件人名称'),
    'mail.baseUrl': httpsOnly(text(form.baseUrl, 2048, '邮件接口地址'), '邮件接口地址'),
    'mail.ttlMs': String(boundedInt(form.ttlMs, 5 * 60_000, 60_000, 30 * 60_000, '验证码有效期须为 1 至 30 分钟')),
    'mail.resendSeconds': String(boundedInt(form.resendSeconds, 60, 10, 600, '重发间隔须为 10 至 600 秒')),
    'mail.timeoutMs': String(boundedInt(form.timeoutMs, 15_000, 3_000, 60_000, '超时须为 3 至 60 秒')),
    'mail.codeLength': String(boundedInt(form.codeLength, 6, 4, 8, '验证码位数须为 4 至 8')),
    'mail.enabled': flag(form, 'enabled', true) ? '1' : '0'
  };
  updateSecret(env, rows, 'mail.password', form, 'password');
  await persistSettings(db, rows);
}

module.exports = { handleAdmin, administrator };
