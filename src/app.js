'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { createDatabase } = require('./db');
const { hashPassword, verifyPassword, issueSession, requireUser } = require('./auth');
const { HttpError, text, safeJson, readBody, ok, fail } = require('./http');
const { sendSms, aiSuggest, verifyUniVerify } = require('./integrations');
const { handleAdmin } = require('./admin');
const { APP_NAME, rebrand } = require('./brand');
const { createCampusRequest, exchangeCampusAuthorization, campusStatus } = require('./campus-auth');

async function appConfig(env, db) {
  const saved = Object.fromEntries((await db.all('SELECT setting_key, value FROM app_settings')).map((row) => [row.setting_key, row.value]));
  const website = env.PUBLIC_URL;
  const config = {
    keyKey: 'ebBPeQnm', name: APP_NAME, description: APP_NAME + '帮助你管理课程与考试，支持教务导入、课表分享、云端备份与恢复，并提供课前提醒、桌面小组件和课程时钟。',
    ...saved, website: saved.website || website, aboutYunshuWebsite: saved.aboutYunshuWebsite || website,
    aboutYunshuWebsiteShow: '1', logo: saved.logo || '', mail: saved.mail || '',
    version: saved.version || env.APP_VERSION || '1.0.0', versionCode: Number(saved.versionCode || env.APP_VERSION_CODE || 1001),
    versionIntro: saved.versionIntro || env.APP_VERSION_NOTES || '', androidUrl: saved.androidUrl || env.APP_DOWNLOAD_URL || null
  };
  config.name = rebrand(config.name); config.description = rebrand(config.description);
  return config;
}

async function loginResponse(db, user, env) {
  if (user.disabled) throw new HttpError(403, '账号已停用');
  const uid = user.uid || user.id;
  return { token: await issueSession(db, uid, Number(env.SESSION_DAYS || 30)), uid, name: user.name, userInfo: { uid, name: user.name } };
}

function phoneNumber(value) {
  if (typeof value !== 'string') throw new HttpError(400, '手机号格式无效');
  const phone = value.replace(/\s/g, '').replace(/^\+86/, '');
  if (!/^1[3-9]\d{9}$/.test(phone)) throw new HttpError(400, '请输入正确的中国大陆手机号');
  return '+86' + phone;
}

function pushClient(value) {
  if (typeof value !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(value)) throw new HttpError(400, '推送标识格式无效');
  return value;
}

function snapshot(payload) {
  const data = safeJson(payload);
  if (!data || Array.isArray(data) || typeof data !== 'object') throw new HttpError(400, '课表数据必须是 JSON 对象');
  return JSON.stringify(data);
}

async function phoneUser(db, phone) {
  const found = await db.get('SELECT * FROM users WHERE phone = ?', [phone]);
  if (found) return found;
  try {
    const row = await db.run('INSERT INTO users(name, phone, created_at) VALUES(?, ?, ?)',
      ['用户' + phone.slice(-4) + '-' + crypto.randomBytes(4).toString('hex'), phone, Date.now()]);
    return db.get('SELECT * FROM users WHERE id = ?', [row.insertId]);
  } catch (error) {
    if (error.code !== 'ER_DUP_ENTRY') throw error;
    const existing = await db.get('SELECT * FROM users WHERE phone = ?', [phone]);
    if (!existing) throw error;
    return existing;
  }
}

async function cleanup(db) {
  const now = Date.now();
  await db.run('DELETE FROM sessions WHERE expires_at <= ?', [now]);
  await db.run('DELETE FROM sms_codes WHERE expires_at < ?', [now - 86400000]);
  await db.run('DELETE FROM shares WHERE expires_at <= ?', [now]);
  await db.run('DELETE FROM admin_sessions WHERE expires_at <= ?', [now]);
  await db.run('DELETE FROM campus_auth_requests WHERE expires_at <= ?', [now]);
}

async function createApp(options = {}) {
  const env = { ...process.env, ...options.env };
  for (const key of ['SESSION_DAYS', 'SHARE_DAYS']) {
    const value = Number(env[key] || 30);
    if (!Number.isSafeInteger(value) || value < 1 || value > 3650) throw new Error(key + ' 必须为 1 到 3650 的整数');
  }
  const bootstrapName = env.BOOTSTRAP_NAME;
  const bootstrapPassword = env.BOOTSTRAP_PASSWORD;
  if ((bootstrapName || bootstrapPassword) && (!bootstrapName || typeof bootstrapPassword !== 'string' || bootstrapPassword.length < 12 || bootstrapPassword.length > 1024)) {
    throw new Error('BOOTSTRAP_NAME 和至少 12 位的 BOOTSTRAP_PASSWORD 必须同时配置');
  }
  const db = options.db || await createDatabase(env);
  try {
    if (bootstrapName) {
      await db.withLock('bootstrap-users', async (tx) => {
        const row = await tx.get('SELECT COUNT(*) AS count FROM users');
        if (row.count === 0) await tx.run('INSERT INTO users(name, password_hash, phone, created_at) VALUES(?, ?, ?, ?)',
          [text(bootstrapName, 100, '用户名', true), hashPassword(bootstrapPassword), env.BOOTSTRAP_PHONE ? phoneNumber(env.BOOTSTRAP_PHONE) : null, Date.now()]);
      });
    }
  } catch (error) { if (!options.db) await db.close(); throw error; }

  const server = http.createServer({ maxHeaderSize: 16384, requestTimeout: 30000, headersTimeout: 15000 }, async (req, res) => {
    let route;
    try {
      const url = new URL(req.url, 'http://localhost'); route = url.pathname;
      if (url.search.length > 4096) throw new HttpError(414, '请求地址过长');
      if (route.startsWith('/admin') && await handleAdmin(req, res, db, url, env)) return;
      if (route === '/' && req.method === 'GET') { ok(res, { name: APP_NAME + ' API', status: 'running', health: '/health', admin: '/admin/' }); return; }
      if (route === '/health' && req.method === 'GET') { await db.get('SELECT 1 AS ready'); ok(res, { status: 'ok' }); return; }
      if (route === '/system/app' && req.method === 'GET') {
        if (url.searchParams.get('key') !== 'ebBPeQnm') throw new HttpError(404, '应用不存在');
        ok(res, await appConfig(env, db)); return;
      }
      const form = ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? {} : await readBody(req);
      if (req.method !== 'POST' && req.method !== 'GET') throw new HttpError(405, '请求方法不支持');
      const user = await requireUser(db, req);

      if (route === '/typechoUsers/userLogin' && req.method === 'POST') {
        const params = safeJson(form.params, 4096);
        const name = text(params.name, 100, '用户名', true);
        if (typeof params.password !== 'string' || params.password.length > 1024) throw new HttpError(400, '密码格式无效');
        const found = await db.get('SELECT * FROM users WHERE name = ?', [name]);
        if (!found || !verifyPassword(params.password, found.password_hash)) throw new HttpError(403, '用户名或密码错误');
        ok(res, await loginResponse(db, found, env)); return;
      }
      if (route === '/sms/sendCode' && req.method === 'POST') { await sendSms(db, phoneNumber(form.phone)); ok(res, null); return; }
      if (route === '/typechoUsers/phoneLogin' && req.method === 'POST') {
        const phone = phoneNumber(form.phone);
        const { tokenHash } = require('./db');
        const valid = await db.transaction(async (tx) => {
          const row = await tx.get('SELECT * FROM sms_codes WHERE phone = ? FOR UPDATE', [phone]);
          if (!row || row.expires_at <= Date.now() || row.attempts >= 5 || typeof form.code !== 'string') return false;
          if (!crypto.timingSafeEqual(Buffer.from(row.code_hash), Buffer.from(tokenHash(form.code)))) {
            await tx.run('UPDATE sms_codes SET attempts = attempts + 1 WHERE phone = ?', [phone]); return false;
          }
          await tx.run('DELETE FROM sms_codes WHERE phone = ?', [phone]); return true;
        });
        if (!valid) throw new HttpError(403, '验证码错误或已失效');
        ok(res, await loginResponse(db, await phoneUser(db, phone), env)); return;
      }
      if (route === '/typechoUsers/univerifyLogin' && req.method === 'POST') {
        const phone = await verifyUniVerify({ access_token: text(form.access_token, 4096, '授权凭证', true), openid: text(form.openid, 512, '授权标识', true) }, env);
        ok(res, await loginResponse(db, await phoneUser(db, phone), env)); return;
      }
      if (route === '/appAuth/request' && req.method === 'POST') {
        ok(res, await createCampusRequest(db, form, env)); return;
      }
      if (route === '/appAuth/token' && req.method === 'POST') {
        const result = await exchangeCampusAuthorization(db, form, env);
        ok(res, { ...await loginResponse(db, result.user, env), created: result.created }); return;
      }

      const publicRoute = ['/timetable/shareCode', '/timetable/importCode', '/timetable/classmates'].includes(route);
      if (!user && !publicRoute) throw new HttpError(401, '用户未登录或Token验证失败');
      if (user?.disabled) throw new HttpError(403, '账号已停用');
      if (route === '/account/campus' && req.method === 'GET') { ok(res, await campusStatus(db, env, user.uid)); return; }
      if (route === '/account/campus/request' && req.method === 'POST') {
        ok(res, await createCampusRequest(db, form, env, user)); return;
      }
      if (route === '/account/campus/bind' && req.method === 'POST') {
        await exchangeCampusAuthorization(db, form, env, user); ok(res, { bound: true }); return;
      }
      if (route === '/typechoUsers/userStatus' && req.method === 'POST') { ok(res, { uid: user.uid, name: user.name }); return; }
      if (route === '/typechoUsers/signOut' && req.method === 'POST') {
        await db.transaction(async (tx) => {
          await tx.get('SELECT id FROM users WHERE id = ? FOR UPDATE', [user.uid]);
          await tx.run('DELETE FROM sessions WHERE token_hash = ?', [user.token_hash]);
          await tx.run("DELETE FROM push_bindings WHERE uid = ? AND app_type = 'timetable'", [user.uid]);
        }); ok(res, null); return;
      }
      if (route === '/typechoUsers/setClientId' && req.method === 'POST') {
        const clientId = text(form.clientId || '', 128, '推送标识'); if (clientId) pushClient(clientId);
        const previous = form.previousClientId ? pushClient(form.previousClientId) : null;
        await db.transaction(async (tx) => {
          const current = await tx.get('SELECT id, disabled FROM users WHERE id = ? FOR UPDATE', [user.uid]);
          if (!current || current.disabled) throw new HttpError(403, '账号已停用');
          if (previous) await tx.run("DELETE FROM push_bindings WHERE client_id = ? AND uid = ? AND app_type = 'timetable'", [previous, user.uid]);
          await tx.run("DELETE FROM push_bindings WHERE uid = ? AND app_type = 'timetable'", [user.uid]);
          if (clientId) await tx.run("INSERT INTO push_bindings(uid, client_id, app_type, updated_at) VALUES(?, ?, 'timetable', ?)", [user.uid, clientId, Date.now()]);
        }); ok(res, null, { pushAppType: 'timetable' }); return;
      }
      if (route === '/timetable/sync' && req.method === 'POST') {
        const payload = snapshot(form.params);
        const base = form.baseUpdatedAt === undefined ? null : Number(form.baseUpdatedAt);
        if (base !== null && (!Number.isSafeInteger(base) || base < 0)) throw new HttpError(400, '备份版本无效');
        const result = await db.transaction(async (tx) => {
          const owner = await tx.get('SELECT id, disabled FROM users WHERE id = ? FOR UPDATE', [user.uid]);
          if (!owner || owner.disabled) throw new HttpError(403, '账号已停用');
          const current = await tx.get('SELECT updated_at FROM timetables WHERE uid = ? FOR UPDATE', [user.uid]);
          const currentVersion = current?.updated_at || 0;
          if ((base === null && current) || (base !== null && base !== currentVersion)) return { conflict: currentVersion };
          const updatedAt = Math.max(Math.floor(Date.now() / 1000), currentVersion + 1);
          await tx.run('INSERT INTO timetables(uid, payload, updated_at) VALUES(?, ?, ?) ON DUPLICATE KEY UPDATE payload = VALUES(payload), updated_at = VALUES(updated_at)', [user.uid, payload, updatedAt]);
          return { updatedAt };
        });
        if (result.conflict !== undefined) fail(res, 409, '云端课表已更新，请确认后覆盖', 409, { cloudUpdatedAt: result.conflict });
        else ok(res, null, result); return;
      }
      if (route === '/timetable/get' && req.method === 'GET') {
        const row = await db.get('SELECT * FROM timetables WHERE uid = ?', [user.uid]);
        if (!row) throw new HttpError(404, '云端暂无课表备份');
        ok(res, { data: row.payload, updated: row.updated_at }); return;
      }
      if (route === '/timetable/shareCode' && req.method === 'POST') {
        const payload = snapshot(form.params); const now = Date.now();
        for (let attempt = 0; attempt < 8; attempt++) {
          const code = crypto.randomBytes(5).toString('hex').slice(0, 6).toUpperCase();
          try {
            await db.run('INSERT INTO shares(code, uid, payload, expires_at, created_at) VALUES(?, ?, ?, ?, ?)', [code, user?.uid || null, payload, now + Number(env.SHARE_DAYS || 30) * 86400000, now]);
            ok(res, { shareCode: code }); return;
          } catch (error) { if (error.code !== 'ER_DUP_ENTRY') throw error; }
        }
        throw new HttpError(503, '分享口令生成繁忙，请重试');
      }
      if (route === '/timetable/importCode' && req.method === 'GET') {
        const code = text(url.searchParams.get('shareCode'), 6, '分享口令', true).toUpperCase();
        if (!/^[A-Z0-9]{6}$/.test(code)) throw new HttpError(400, '分享口令格式无效');
        const row = await db.get('SELECT payload FROM shares WHERE code = ? AND expires_at > ?', [code, Date.now()]);
        if (!row) throw new HttpError(404, '口令无效或已过期');
        ok(res, { data: row.payload }); return;
      }
      if (route === '/timetable/classmates' && req.method === 'GET') {
        const name = text(url.searchParams.get('courseName'), 200, '课程名称', true);
        const section = text(url.searchParams.get('sectionLabel') || '', 100, '节次');
        const teacher = text(url.searchParams.get('teacher') || '', 100, '教师');
        const range = /^第(\d+)(?:-(\d+))?节$/.exec(section);
        if (section && !range) throw new HttpError(400, '节次格式无效');
        const rows = user ? await db.all('SELECT payload FROM timetables WHERE uid <> ?', [user.uid]) : await db.all('SELECT payload FROM timetables');
        let count = 0;
        for (const row of rows) {
          const payload = JSON.parse(row.payload);
          const found = Object.values(payload.allTimetables || {}).some((week) => Array.isArray(week) && week.some((line) =>
            Array.isArray(line) && line.some((cell) => cell && cell.name === name && (cell.teacher || '') === teacher &&
              (!range || (cell.nativeStartSection === Number(range[1]) && cell.nativeEndSection === Number(range[2] || range[1]))))));
          if (found) count++;
        } ok(res, { count, countText: count ? '约 ' + count + ' 人' : '' }); return;
      }
      if (route === '/userRelation/myRelation' && req.method === 'GET') { ok(res, { hasRelation: false }); return; }
      if (route === '/userRelation/partnerTimetable' && req.method === 'GET') throw new HttpError(404, '暂无伙伴关系');
      if (route === '/exam/myExams' && req.method === 'GET') { ok(res, { list: [] }); return; }
      if (route === '/timetable/parseEdu' && req.method === 'POST') {
        if (text(form.schoolId, 50, '学校', true) !== 'guat') throw new HttpError(400, '该学校请在客户端内直接解析');
        const content = await aiSuggest(text(form.html, 200 * 1024, '课表页面', true), env); ok(res, { courses: JSON.parse(content).courses }); return;
      }
      if (route === '/gpt/aiSuggest' && req.method === 'POST') {
        if (text(form.scene, 50, '场景', true) !== 'timetable') throw new HttpError(400, '不支持的 AI 场景');
        ok(res, { content: await aiSuggest(text(form.context, 200 * 1024, '内容', true), env) }); return;
      }
      throw new HttpError(404, '接口不存在');
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      if (error instanceof HttpError) fail(res, error.status, error.message, error.code);
      else if (error?.code === 'ER_DUP_ENTRY') fail(res, 409, '该数据已被使用，请刷新后重试');
      else {
        console.error('[' + new Date().toISOString() + '] ' + req.method + ' ' + (route || req.url) + ': ' + (error?.code || error?.name || 'Error'));
        fail(res, 500, '服务器处理失败，请稍后重试');
      }
    }
  });
  let cleaning = null;
  const timer = setInterval(() => {
    if (!cleaning) cleaning = cleanup(db).catch((error) => console.error('会话清理失败：' + (error.code || error.name))).finally(() => { cleaning = null; });
  }, 3600000);
  timer.unref();
  server.once('close', () => clearInterval(timer));
  server.shutdown = async () => {
    clearInterval(timer);
    if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (cleaning) await cleaning;
    await db.close();
  };
  server.keepAliveTimeout = 5000;
  return server;
}

module.exports = { createApp };
