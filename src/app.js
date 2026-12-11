'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { createDatabase, tokenHash } = require('./db');
const { hashPassword, verifyPasswordAsync, issueSession, requireUser } = require('./auth');
const { HttpError, text, multilineText, safeJson, readBody, ok, fail } = require('./http');
const { request, sendSms, aiSuggest, verifyUniVerify, resolveAiSettings,
  resolveSmsSettings, resolveMailSettings, resolveUniVerifySettings } = require('./integrations');
const { mailAddress } = require('./mail');
const { emailAddress, codeValue, checkEmailCode, requestLoginCode, sendEmailCode, loginWithEmailCode } = require('./email-login');
const { parseTimetable, PART_LIMIT } = require('./edu-ai');
const { parseDeterministic } = require('./edu-parse');
const { handleAdmin } = require('./admin');
const { APP_NAME, rebrand } = require('./brand');
const { resolveCampusSettings, createCampusRequest, exchangeCampusAuthorization, campusStatus } = require('./campus-auth');

async function appConfig(env, db) {
  const publicKeys = [
    'name', 'description', 'website', 'logo', 'mail', 'version', 'versionCode', 'versionIntro', 'androidUrl',
    'aboutYunshuWebsite', 'aboutSchoolWebsite', 'aboutSchoolWebsiteShow', 'aboutSocialLinks', 'aboutPartners',
    'aboutRecordNumber', 'aboutRecordNumberShow', 'aboutCopyright', 'aboutCopyrightShow',
    'aboutPoliceRecordNumber', 'aboutPoliceRecordNumberShow', 'aboutAlgorithmRecordNumber', 'aboutAlgorithmRecordNumberShow'
  ];
  const placeholders = publicKeys.map(() => '?').join(', ');
  const rows = await db.all(`SELECT setting_key, value FROM app_settings WHERE setting_key IN (${placeholders})`, publicKeys);
  const saved = Object.fromEntries(rows.map((row) => [row.setting_key, row.value]));
  // 管理员可以保留暂不展示的文案，公开接口只返回启用的声明。
  for (const key of ['aboutRecordNumber', 'aboutCopyright']) {
    if (!['1', 'true'].includes(saved[`${key}Show`]) || !saved[key]?.trim()) delete saved[key];
  }
  const [sms, univerify, campus, mail] = await Promise.all([
    resolveSmsSettings(env, db), resolveUniVerifySettings(env, db), resolveCampusSettings(env, db), resolveMailSettings(env, db)
  ]);
  const website = env.PUBLIC_URL;
  const config = {
    keyKey: 'ebBPeQnm', name: APP_NAME, description: APP_NAME + '帮助你管理课程与考试，支持教务导入、课表分享、云端备份与恢复，并提供课前提醒、桌面小组件和课程时钟。',
    ...saved, website: saved.website || website, aboutYunshuWebsite: saved.aboutYunshuWebsite || website,
    aboutYunshuWebsiteShow: '1', logo: saved.logo || '', mail: saved.mail || '',
    version: saved.version || env.APP_VERSION || '1.0.0', versionCode: Number(saved.versionCode || env.APP_VERSION_CODE || 1001),
    versionIntro: saved.versionIntro || env.APP_VERSION_NOTES || '', androidUrl: saved.androidUrl || env.APP_DOWNLOAD_URL || null,
    // 客户端据此决定入口显隐与倒计时，只暴露开关与限额，绝不带出任何凭据。
    integrations: {
      sms: { enabled: sms.configured, resendSeconds: sms.resendSeconds, codeLength: sms.codeLength },
      uniVerify: { enabled: univerify.configured },
      campus: { enabled: campus.configured },
      mail: { enabled: mail.configured, resendSeconds: mail.resendSeconds, codeLength: mail.codeLength }
    }
  };
  config.name = rebrand(config.name); config.description = rebrand(config.description);
  return config;
}

/**
 * AI 解析限流：按「逻辑解析」计数，一次请求内即使多段分片也只算一次，
 * 避免分片把用户额度瞬间打满。仅在进程内滑动窗口计数，不落库。
 */
const eduAiHits = new Map();
const EDU_AI_HOUR_LIMIT = 10;
const EDU_AI_DAY_LIMIT = 30;
const EDU_AI_HOUR_MS = 3600_000;
const EDU_AI_DAY_MS = 86400_000;
const EDU_AI_ACTIVE_LIMIT = 4;
const EDU_AI_RESULT_LIMIT = 128;
const EDU_AI_RESULT_TTL_MS = 5 * 60_000;
const EDU_AI_LEASE_MS = 150_000;

function eduAiJobStatus(job, now) {
  if (job.result !== null) return 'completed';
  return job.error_status !== null || Number(job.lease_until) <= now ? 'failed' : 'processing';
}

function checkEduAiRate(uid) {
  const now = Date.now();
  const hits = (eduAiHits.get(uid) || []).filter((at) => now - at < EDU_AI_DAY_MS);
  const hourly = hits.filter((at) => now - at < EDU_AI_HOUR_MS).length;
  if (hourly >= EDU_AI_HOUR_LIMIT) throw new HttpError(429, `AI 解析每小时最多 ${EDU_AI_HOUR_LIMIT} 次，请稍后再试`);
  if (hits.length >= EDU_AI_DAY_LIMIT) throw new HttpError(429, `AI 解析每天最多 ${EDU_AI_DAY_LIMIT} 次，请稍后再试`);
  hits.push(now);
  eduAiHits.set(uid, hits);
  if (eduAiHits.size > 10_000) {
    for (const [key, value] of eduAiHits) { if (!value.some((at) => now - at < EDU_AI_DAY_MS)) eduAiHits.delete(key); }
  }
}

/** 记录 AI 解析结果用于容量与失败率观测；绝不写入课表原文或个人课表内容。 */
async function recordEduAi(db, uid, row) {
  await db.run('INSERT INTO edu_ai_log(uid, created_at, input_bytes, parts, courses, notices, outcome, duration_ms) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
    [uid, Date.now(), row.inputBytes, row.parts, row.courses, row.notices, row.outcome, row.durationMs]);
}

/** 邮箱绑定是可选能力：后台没配好发信时，客户端连入口都不显示。 */
async function emailStatus(db, env, uid) {
  const settings = await resolveMailSettings(env, db);
  const row = await db.get('SELECT email, verified, created_at FROM user_emails WHERE uid = ?', [uid]);
  return {
    mailEnabled: settings.configured,
    bound: Boolean(row),
    email: row ? row.email : '',
    verified: Boolean(row && Number(row.verified) === 1),
    boundAt: row ? Number(row.created_at) : 0
  };
}

/**
 * 发送绑定邮箱的验证码。
 *
 * 邮箱可能被别人占用，这里不做「是否已被绑定」的预检：预检会把「谁绑了这个邮箱」
 * 泄漏给任何登录用户。真正的冲突在 bindEmail 的事务里以唯一键为准。
 */
async function requestEmailCode(db, env, form) {
  const settings = await resolveMailSettings(env, db);
  if (!settings.configured) throw new HttpError(503, '邮箱服务尚未配置，请联系管理员');
  const address = mailAddress(form.email);
  if (!address) throw new HttpError(400, '邮箱格式无效');
  return sendEmailCode(db, settings, address, 'bind');
}

async function bindEmail(db, uid, form) {
  const address = emailAddress(form.email);
  const code = codeValue(form.code);
  const result = await db.transaction(async (tx) => {
    const owner = await tx.get('SELECT id, disabled FROM users WHERE id = ? FOR UPDATE', [uid]);
    if (!owner || owner.disabled) throw new HttpError(403, '账号已停用');
    if (!await checkEmailCode(tx, address, code, 'bind')) return null;
    const taken = await tx.get('SELECT uid FROM user_emails WHERE email = ? AND uid <> ?', [address, uid]);
    if (taken) throw new HttpError(409, '该邮箱已被其他账号绑定');
    const now = Date.now();
    await tx.run('INSERT INTO user_emails(uid, email, verified, created_at, updated_at) VALUES(?, ?, 1, ?, ?) ' +
      'ON DUPLICATE KEY UPDATE email = VALUES(email), verified = 1, updated_at = VALUES(updated_at)',
      [uid, address, now, now]);
    await tx.run('DELETE FROM email_codes WHERE email = ?', [address]);
    return { bound: true, email: address, verified: true };
  });
  if (result === null) throw new HttpError(403, '验证码错误或已失效');
  return result;
}

async function loginResponse(db, user, env) {  if (user.disabled) throw new HttpError(403, '账号已停用');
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
  await db.run('DELETE FROM email_codes WHERE expires_at < ?', [now - 86400000]);
  await db.run('DELETE FROM code_send_reservations WHERE expires_at <= ?', [now]);
  await db.run('DELETE FROM shares WHERE expires_at <= ?', [now]);
  await db.run('DELETE FROM timetable_history WHERE expires_at <= ?', [now]);
  await db.run('DELETE FROM admin_sessions WHERE expires_at <= ?', [now]);
  await db.run('DELETE FROM campus_auth_requests WHERE expires_at <= ?', [now]);
}

async function createApp(options = {}) {
  const env = { ...process.env, ...options.env };
  const deterministicEduSchools = new Set(['guat', 'gxstnu', 'auto']);
  const disabledEduSchools = new Set((env.EDU_DISABLED_SCHOOLS || '').split(',').map(id => id.trim()).filter(Boolean));
  for (const id of disabledEduSchools) {
    if (!deterministicEduSchools.has(id)) {
      throw new Error('EDU_DISABLED_SCHOOLS 包含未知教务适配编号');
    }
  }
  const aiLogDays = Number(env.EDU_AI_LOG_RETENTION_DAYS || 0);
  if (!Number.isSafeInteger(aiLogDays) || (aiLogDays !== 0 && (aiLogDays < 7 || aiLogDays > 3650))) {
    throw new Error('EDU_AI_LOG_RETENTION_DAYS 必须为 0 或 7 到 3650 的整数');
  }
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

  const shareRequestsByPeer = new Map();
  let shareWindowEndsAt = 0;
  let shareRequestsTotal = 0;
  function limitShareImport(req, res) {
    const now = Date.now();
    if (now >= shareWindowEndsAt) {
      shareWindowEndsAt = now + 60000;
      shareRequestsTotal = 0;
      shareRequestsByPeer.clear();
    }
    const peer = req.socket.remoteAddress || '';
    const requests = shareRequestsByPeer.get(peer) || 0;
    if (requests >= 60 || shareRequestsTotal >= 600) {
      res.setHeader('Retry-After', Math.ceil((shareWindowEndsAt - now) / 1000));
      throw new HttpError(429, '分享口令查询过于频繁，请稍后重试');
    }
    shareRequestsByPeer.set(peer, requests + 1);
    shareRequestsTotal++;
  }

  const eduAiActive = new Set();
  const eduAiTasks = new Set();
  const eduAiShutdown = new AbortController();

  async function runEduAi(uid, raw, settings, limits, signal) {
    const started = Date.now();
    const stats = { inputBytes: Buffer.byteLength(raw), parts: 1, courses: 0, notices: 0, outcome: 'error' };
    try {
      const result = await parseTimetable(raw, { ...settings, request }, limits, signal);
      Object.assign(stats, { parts: result.attempts, courses: result.courses.length, notices: result.notices.length, outcome: 'ok' });
      return { courses: result.courses, notices: result.notices };
    } catch (error) {
      stats.parts = error?.parts || 1;
      if (error instanceof HttpError) stats.outcome = String(error.status);
      throw error;
    } finally {
      void recordEduAi(db, uid, { ...stats, durationMs: Date.now() - started }).catch((error) => {
        console.error('AI 解析审计写入失败：' + (error.code || error.name));
      });
    }
  }

  const server = http.createServer({ maxHeaderSize: 16384, requestTimeout: 30000, headersTimeout: 15000 }, async (req, res) => {
    const traceId = crypto.randomUUID();
    res.setHeader('X-Request-ID', traceId);
    let route;
    let eduAiJobId;
    const startedAt = Date.now();
    res.once('finish', () => {
      if (res.statusCode < 400) return;
      console.info('api.error', JSON.stringify({ requestId: traceId, jobId: eduAiJobId, status: res.statusCode,
        durationMs: Date.now() - startedAt }));
    });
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
        if (!found || !(await verifyPasswordAsync(params.password, found.password_hash))) throw new HttpError(403, '用户名或密码错误');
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
        const phone = await verifyUniVerify({ access_token: text(form.access_token, 4096, '授权凭证', true), openid: text(form.openid, 512, '授权标识', true) }, env, db);
        ok(res, await loginResponse(db, await phoneUser(db, phone), env)); return;
      }
      if (route === '/appAuth/request' && req.method === 'POST') {
        ok(res, await createCampusRequest(db, form, env)); return;
      }
      // 邮箱验证码登录 / 注册：与手机号登录同级的公开入口，不进登录态校验。
      // 「未注册即自动注册」在 loginWithEmailCode 的事务里完成，这里只负责路由。
      if (route === '/typechoUsers/email/code' && req.method === 'POST') {
        ok(res, await requestLoginCode(db, env, form, req)); return;
      }
      if (route === '/typechoUsers/emailLogin' && req.method === 'POST') {
        ok(res, await loginResponse(db, await loginWithEmailCode(db, env, form), env)); return;
      }
      if (route === '/appAuth/token' && req.method === 'POST') {
        const result = await exchangeCampusAuthorization(db, form, env);
        ok(res, { ...await loginResponse(db, result.user, env), created: result.created }); return;
      }

      const publicRoute = ['/timetable/shareCode', '/timetable/importCode'].includes(route);
      if (!user && !publicRoute) throw new HttpError(401, '用户未登录或Token验证失败');
      if (user?.disabled) throw new HttpError(403, '账号已停用');
      if (route === '/account/export' && req.method === 'GET') {
        res.setHeader('Cache-Control', 'no-store');
        const result = await db.transaction(async (tx) => {
          const profile = await tx.get('SELECT id AS uid, name, phone, created_at AS createdAt FROM users WHERE id = ? AND disabled = 0 FOR UPDATE', [user.uid]);
          if (!profile) throw new HttpError(403, '账号已停用');
          const session = await tx.get('SELECT token_hash FROM sessions WHERE token_hash = ? AND uid = ? AND expires_at > ? FOR UPDATE',
            [user.token_hash, user.uid, Date.now()]);
          if (!session) throw new HttpError(401, '请重新登录');
          const email = await tx.get('SELECT email, verified, created_at AS createdAt FROM user_emails WHERE uid = ?', [user.uid]);
          const campusBindings = await tx.all('SELECT issuer, created_at AS createdAt FROM external_identities WHERE uid = ? ORDER BY issuer', [user.uid]);
          const timetable = await tx.get('SELECT payload AS data, updated_at AS updated FROM timetables WHERE uid = ?', [user.uid]);
          const exportedAt = Date.now();
          const timetableHistory = await tx.all('SELECT payload AS data, updated_at AS updated, expires_at AS expiresAt FROM timetable_history WHERE uid = ? AND expires_at > ? ORDER BY updated_at DESC LIMIT 5',
            [user.uid, exportedAt]);
          const shares = await tx.all('SELECT created_at AS createdAt, expires_at AS expiresAt FROM shares WHERE uid = ? AND expires_at > ? ORDER BY created_at DESC, code LIMIT 100',
            [user.uid, exportedAt]);
          return { version: 1, exportedAt, profile, email, campusBindings, timetable, timetableHistory, shares };
        });
        ok(res, result); return;
      }
      if (route === '/account/campus' && req.method === 'GET') { ok(res, await campusStatus(db, env, user.uid)); return; }
      if (route === '/account/campus/request' && req.method === 'POST') {
        ok(res, await createCampusRequest(db, form, env, user)); return;
      }
      if (route === '/account/campus/bind' && req.method === 'POST') {
        await exchangeCampusAuthorization(db, form, env, user); ok(res, { bound: true }); return;
      }
      if (route === '/account/email' && req.method === 'GET') { ok(res, await emailStatus(db, env, user.uid)); return; }
      if (route === '/account/email/code' && req.method === 'POST') {
        ok(res, await requestEmailCode(db, env, form)); return;
      }
      if (route === '/account/email/bind' && req.method === 'POST') {
        ok(res, await bindEmail(db, user.uid, form)); return;
      }
      if (route === '/account/email/unbind' && req.method === 'POST') {
        await db.transaction(async (tx) => {
          const row = await tx.get('SELECT email FROM user_emails WHERE uid = ? FOR UPDATE', [user.uid]);
          if (!row) throw new HttpError(400, '当前账号尚未绑定邮箱');
          await tx.run('DELETE FROM user_emails WHERE uid = ?', [user.uid]);
          await tx.run('DELETE FROM email_codes WHERE email = ?', [row.email]);
        });
        ok(res, { bound: false }); return;
      }
      if (route === '/typechoUsers/userStatus' && req.method === 'POST') { ok(res, { uid: user.uid, name: user.name }); return; }
      if (route === '/typechoUsers/signOut' && req.method === 'POST') {
        await db.transaction(async (tx) => {
          await tx.get('SELECT id FROM users WHERE id = ? FOR UPDATE', [user.uid]);
          await tx.run('DELETE FROM sessions WHERE token_hash = ?', [user.token_hash]);
        }); ok(res, null); return;
      }
      if (route === '/typechoUsers/signOutAll' && req.method === 'POST') {
        await db.transaction(async (tx) => {
          const account = await tx.get('SELECT id, disabled FROM users WHERE id = ? FOR UPDATE', [user.uid]);
          if (!account || account.disabled) throw new HttpError(403, '账号已停用');
          const session = await tx.get('SELECT token_hash FROM sessions WHERE token_hash = ? AND uid = ? AND expires_at > ? FOR UPDATE',
            [user.token_hash, user.uid, Date.now()]);
          if (!session) throw new HttpError(401, '请重新登录');
          await tx.run("DELETE FROM push_bindings WHERE uid = ? AND app_type = 'timetable'", [user.uid]);
          await tx.run('DELETE FROM sessions WHERE uid = ?', [user.uid]);
        }); ok(res, null); return;
      }
      if (route === '/typechoUsers/setClientId' && req.method === 'POST') {
        const clientId = text(form.clientId || '', 128, '推送标识'); if (clientId) pushClient(clientId);
        const previous = form.previousClientId ? pushClient(form.previousClientId) : null;
        await db.transaction(async (tx) => {
          const current = await tx.get('SELECT id, disabled FROM users WHERE id = ? FOR UPDATE', [user.uid]);
          if (!current || current.disabled) throw new HttpError(403, '账号已停用');
          const session = await tx.get('SELECT token_hash FROM sessions WHERE token_hash = ? AND uid = ? AND expires_at > ? FOR UPDATE',
            [user.token_hash, user.uid, Date.now()]);
          if (!session) throw new HttpError(401, '请重新登录');
          await tx.run("DELETE FROM push_bindings WHERE session_hash = ? AND app_type = 'timetable'", [user.token_hash]);
          if (previous) await tx.run("DELETE FROM push_bindings WHERE client_id = ? AND uid = ? AND app_type = 'timetable' AND session_hash IS NULL", [previous, user.uid]);
          if (clientId) {
            await tx.run("DELETE FROM push_bindings WHERE client_id = ? AND uid = ? AND app_type = 'timetable'", [clientId, user.uid]);
            await tx.run("INSERT INTO push_bindings(uid, client_id, app_type, updated_at, session_hash) VALUES(?, ?, 'timetable', ?, ?)",
              [user.uid, clientId, Date.now(), user.token_hash]);
          }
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
          if (current) {
            const now = Date.now();
            await tx.run('INSERT INTO timetable_history(uid, updated_at, payload, expires_at) SELECT uid, updated_at, payload, ? FROM timetables WHERE uid = ?',
              [now + 30 * 86400000, user.uid]);
            await tx.run('DELETE FROM timetable_history WHERE uid = ? AND expires_at <= ?', [user.uid, now]);
            const oldest = await tx.get('SELECT updated_at FROM timetable_history WHERE uid = ? ORDER BY updated_at DESC LIMIT 1 OFFSET 5', [user.uid]);
            if (oldest) await tx.run('DELETE FROM timetable_history WHERE uid = ? AND updated_at <= ?', [user.uid, oldest.updated_at]);
          }
          await tx.run('INSERT INTO timetables(uid, payload, updated_at) VALUES(?, ?, ?) ON DUPLICATE KEY UPDATE payload = VALUES(payload), updated_at = VALUES(updated_at)', [user.uid, payload, updatedAt]);
          return { updatedAt };
        });
        if (result.conflict !== undefined) fail(res, 409, '云端课表已更新，请确认后覆盖', 409, { cloudUpdatedAt: result.conflict });
        else ok(res, null, result); return;
      }
      if (route === '/timetable/get' && req.method === 'GET') {
        res.setHeader('Cache-Control', 'no-store');
        if (url.searchParams.has('version')) {
          const version = Number(url.searchParams.get('version'));
          if (!Number.isSafeInteger(version) || version < 1) throw new HttpError(400, '备份版本无效');
          const historical = await db.get('SELECT payload, updated_at FROM timetable_history WHERE uid = ? AND updated_at = ? AND expires_at > ?',
            [user.uid, version, Date.now()]);
          if (!historical) throw new HttpError(404, '该备份版本不存在或已过期');
          ok(res, { data: historical.payload, updated: historical.updated_at }); return;
        }
        const row = await db.get('SELECT * FROM timetables WHERE uid = ?', [user.uid]);
        if (!row) throw new HttpError(404, '云端暂无课表备份');
        ok(res, { data: row.payload, updated: row.updated_at }); return;
      }
      if (route === '/timetable/history' && req.method === 'GET') {
        res.setHeader('Cache-Control', 'no-store');
        const versions = await db.all('SELECT updated_at AS updated, expires_at AS expiresAt FROM timetable_history WHERE uid = ? AND expires_at > ? ORDER BY updated_at DESC LIMIT 5',
          [user.uid, Date.now()]);
        ok(res, versions); return;
      }
      if (route === '/timetable/shareCode' && req.method === 'POST') {
        const longCode = form.format === 'long';
        if (longCode && !user) throw new HttpError(401, '请登录后创建新版分享');
        const payload = snapshot(form.params); const now = Date.now();
        const days = Number(env.SHARE_DAYS || 7);
        const expiresAt = now + (Number.isFinite(days) && days > 0 ? days : 7) * 86400000;
        for (let attempt = 0; attempt < 8; attempt++) {
          const code = crypto.randomBytes(longCode ? 16 : 3).toString('hex').toUpperCase();
          try {
            await db.run('INSERT INTO shares(code, uid, payload, expires_at, created_at) VALUES(?, ?, ?, ?, ?)', [code, user?.uid || null, payload, expiresAt, now]);
            ok(res, { shareCode: code, expiresAt }); return;
          } catch (error) { if (error.code !== 'ER_DUP_ENTRY') throw error; }
        }
        throw new HttpError(503, '分享口令生成繁忙，请重试');
      }
      if (route === '/timetable/shares' && req.method === 'GET') {
        res.setHeader('Cache-Control', 'no-store');
        const rows = await db.all('SELECT code, created_at, expires_at FROM shares WHERE uid = ? AND expires_at > ? ORDER BY created_at DESC, code LIMIT 100', [user.uid, Date.now()]);
        ok(res, { rows }); return;
      }
      if (route === '/timetable/shares/revoke' && req.method === 'POST') {
        const code = text(form.shareCode, 32, '分享口令', true).toUpperCase();
        if (!/^(?:[A-Z0-9]{6}|[A-F0-9]{32})$/.test(code)) throw new HttpError(400, '分享口令格式无效');
        const result = await db.run('DELETE FROM shares WHERE code = ? AND uid = ?', [code, user.uid]);
        if (!result.affectedRows) throw new HttpError(404, '分享不存在');
        ok(res, null); return;
      }
      if (route === '/timetable/importCode' && req.method === 'GET') {
        res.setHeader('Cache-Control', 'no-store');
        limitShareImport(req, res);
        const code = text(url.searchParams.get('shareCode'), 32, '分享口令', true).toUpperCase();
        if (!/^(?:[A-Z0-9]{6}|[A-F0-9]{32})$/.test(code)) throw new HttpError(400, '分享口令格式无效');
        const row = await db.get('SELECT payload FROM shares WHERE code = ? AND expires_at > ?', [code, Date.now()]);
        if (!row) throw new HttpError(404, '口令无效或已过期');
        ok(res, { data: row.payload }); return;
      }
      if (route === '/timetable/classmates' && req.method === 'GET') {
        res.setHeader('Cache-Control', 'no-store');
        ok(res, { available: false, count: null, countText: '' }); return;
      }
      if (route === '/userRelation/myRelation' && req.method === 'GET') { ok(res, { hasRelation: false }); return; }
      if (route === '/userRelation/partnerTimetable' && req.method === 'GET') throw new HttpError(404, '暂无伙伴关系');
      if (route === '/exam/myExams' && req.method === 'GET') { ok(res, { list: [] }); return; }
      if (route === '/timetable/parseEdu' && req.method === 'POST') {
        const school = text(form.schoolId, 50, '学校', true);
        if (disabledEduSchools.has(school)) {
          throw new HttpError(410, '该教务导入方式已停用，请返回选择其他导入方式');
        }
        const page = multilineText(form.html, 2 * 1024 * 1024, '课表页面', true);
        // 已适配学校走服务端确定性解析：不消耗 AI 额度，也不把课表交给第三方模型。
        if (deterministicEduSchools.has(school)) {
          const parsed = parseDeterministic(page);
          ok(res, { courses: parsed.courses, system: parsed.system }); return;
        }
        throw new HttpError(422, '该学校暂无直接解析适配，请使用应用内的 AI 课表导入入口');
      }
      if (route === '/gpt/aiSuggest' && req.method === 'POST') {
        if (text(form.scene, 50, '场景', true) !== 'timetable') throw new HttpError(400, '不支持的 AI 场景');
        const context = multilineText(form.context, 200 * 1024, '内容', true);
        if (/<(?:\/?[a-z][\w:-]*(?=[\s/>])|[!?])/i.test(context)) {
          throw new HttpError(422, '旧版 AI 接口只接受课表文本，请使用应用内的 AI 课表导入入口');
        }
        ok(res, { content: await aiSuggest(context, env, db) }); return;
      }
      if (route === '/timetable/eduAiInfo' && req.method === 'GET') {
        const settings = await resolveAiSettings(env, db);
        res.setHeader('Cache-Control', 'no-store');
        ok(res, {
          enabled: settings.configured, maxInputBytes: settings.maxInputBytes, maxParts: PART_LIMIT,
          courseProtocolVersion: 1, disabledSchoolIds: [...disabledEduSchools]
        }); return;
      }
      if (route === '/timetable/eduAiResult' && req.method === 'GET') {
        res.setHeader('Cache-Control', 'no-store');
        const now = Date.now();
        const job = await db.get('SELECT id, result, error_status, error_message, error_code, lease_until FROM edu_ai_jobs WHERE id = ? AND uid = ? AND expires_at > ?',
          [url.searchParams.get('jobId'), user.uid, now]);
        if (!job) throw new HttpError(404, 'AI 解析任务已失效，请重新解析课表');
        eduAiJobId = job.id;
        if (job.error_status !== null) throw new HttpError(job.error_status, job.error_message, JSON.parse(job.error_code));
        const status = eduAiJobStatus(job, now);
        if (status === 'failed') throw new HttpError(503, '上次解析已中断，未导入课程，请重新解析');
        ok(res, status === 'completed' ? { status, ...JSON.parse(job.result) } : { status }); return;
      }
      if (route === '/timetable/eduAiCurrent' && req.method === 'GET') {
        res.setHeader('Cache-Control', 'no-store');
        const now = Date.now();
        const job = await db.get('SELECT id, lease_until, error_status, IF(result IS NULL, NULL, 1) AS result FROM edu_ai_jobs WHERE uid = ? AND expires_at > ? ORDER BY created_at DESC, id DESC LIMIT 1',
          [user.uid, now]);
        ok(res, job ? { jobId: job.id, status: eduAiJobStatus(job, now) } : null); return;
      }
      if (route === '/timetable/parseEduAi' && req.method === 'POST') {
        if (form.courseProtocolVersion !== undefined && form.courseProtocolVersion !== '1') {
          throw new HttpError(400, '不支持该课表解析协议版本，请更新应用后重试');
        }
        const settings = await resolveAiSettings(env, db);
        if (!settings.configured) throw new HttpError(503, 'AI 服务尚未配置');
        const raw = multilineText(form.content, 1024 * 1024, '课表内容', true);
        // 后台可把上限下调到 32 KiB；发布前必须真正生效，否则 eduAiInfo 的承诺只是展示值。
        if (Buffer.byteLength(raw) > settings.maxInputBytes) {
          throw new HttpError(413, `课表内容超过 ${Math.floor(settings.maxInputBytes / 1024)} KiB 上限，请仅提交当前学期课表页`);
        }
        const limits = {
          maxWeek: form.maxWeek === undefined ? undefined : Number(form.maxWeek),
          sectionCount: form.sectionCount === undefined ? undefined : Number(form.sectionCount)
        };
        if (limits.maxWeek !== undefined && (!Number.isInteger(limits.maxWeek) || limits.maxWeek < 1 || limits.maxWeek > 52)) {
          throw new HttpError(400, '本地总周数无效');
        }
        if (limits.sectionCount !== undefined && (!Number.isInteger(limits.sectionCount) || limits.sectionCount < 1 || limits.sectionCount > 256)) {
          throw new HttpError(400, '本地时间模板节数无效');
        }
        if (eduAiShutdown.signal.aborted) throw eduAiShutdown.signal.reason;
        const requestId = form.async === '1' ? form.requestId : undefined;
        if (requestId !== undefined && (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{16,80}$/.test(requestId))) {
          throw new HttpError(400, 'AI 解析请求标识无效');
        }
        const requestHash = crypto.createHash('sha256')
          .update(JSON.stringify([1, raw, limits.maxWeek, limits.sectionCount])).digest('hex');
        if (form.async === '1') {
          const job = await db.withLock('edu-ai-admission', async (tx) => {
            const now = Date.now();
            await tx.run('DELETE FROM edu_ai_jobs WHERE expires_at <= ?', [now]);
            if (requestId !== undefined) {
              const existing = await tx.get('SELECT id, request_hash, lease_until, error_status, IF(result IS NULL, NULL, 1) AS result FROM edu_ai_jobs WHERE uid = ? AND request_id = ?', [user.uid, requestId]);
              if (existing) {
                if (existing.request_hash !== requestHash) throw new HttpError(409, '该请求标识已用于另一份课表');
                return { jobId: existing.id, status: eduAiJobStatus(existing, now), created: false };
              }
            }
            const merged = await tx.get('SELECT id, request_hash, lease_until, error_status, IF(result IS NULL, NULL, 1) AS result FROM edu_ai_jobs WHERE uid = ? AND request_hash = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 1', [user.uid, requestHash, now]);
            if (merged) return { jobId: merged.id, status: eduAiJobStatus(merged, now), created: false };
            const active = await tx.get('SELECT COUNT(*) AS total, SUM(uid = ?) AS owned FROM edu_ai_jobs WHERE lease_until > ? AND result IS NULL AND error_status IS NULL', [user.uid, now]);
            if (eduAiActive.has(user.uid) || Number(active.owned) > 0) throw new HttpError(429, '已有课表解析任务正在处理，请稍后重试');
            const retained = await tx.get('SELECT COUNT(*) AS total FROM edu_ai_jobs');
            if (Number(active.total) + eduAiActive.size >= EDU_AI_ACTIVE_LIMIT || Number(retained.total) >= EDU_AI_RESULT_LIMIT) throw new HttpError(429, 'AI 解析繁忙，请稍后重试');
            checkEduAiRate(user.uid);
            const jobId = crypto.randomUUID();
            const leaseUntil = now + EDU_AI_LEASE_MS;
            await tx.run('INSERT INTO edu_ai_jobs (id, uid, request_id, request_hash, created_at, lease_until, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
              [jobId, user.uid, requestId ?? null, requestHash, now, leaseUntil, leaseUntil + EDU_AI_RESULT_TTL_MS]);
            return { jobId, status: 'processing', created: true };
          });
          console.info('edu_ai.accepted', JSON.stringify({ requestId: traceId, jobId: job.jobId, created: job.created }));
          if (job.created) {
            const task = runEduAi(user.uid, raw, settings, limits, eduAiShutdown.signal).then((result) =>
              db.run('UPDATE edu_ai_jobs SET result = ?, expires_at = ? WHERE id = ? AND lease_until > ?',
                [JSON.stringify(result), Date.now() + EDU_AI_RESULT_TTL_MS, job.jobId, Date.now()]), (error) => {
              const failure = error instanceof HttpError ? error : new HttpError(500, 'AI 解析失败，未导入课程，请稍后重试');
              return db.run('UPDATE edu_ai_jobs SET error_status = ?, error_message = ?, error_code = ?, expires_at = ? WHERE id = ? AND lease_until > ?',
                [failure.status, failure.message.slice(0, 512), JSON.stringify(failure.code), Date.now() + EDU_AI_RESULT_TTL_MS, job.jobId, Date.now()]);
            }).then((write) => {
              if (!write.affectedRows) {
                console.warn('edu_ai.store_skipped', JSON.stringify({ requestId: traceId, jobId: job.jobId }));
              }
            }).catch((error) => console.error('edu_ai.store_failed', JSON.stringify({
              requestId: traceId, jobId: job.jobId, type: error?.code || error?.name || 'Error'
            })))
              .finally(() => eduAiTasks.delete(task));
            eduAiTasks.add(task);
          }
          ok(res, { status: job.status, jobId: job.jobId });
          return;
        }
        await db.withLock('edu-ai-admission', async (tx) => {
          const active = await tx.get('SELECT COUNT(*) AS total, SUM(uid = ?) AS owned FROM edu_ai_jobs WHERE lease_until > ? AND result IS NULL AND error_status IS NULL', [user.uid, Date.now()]);
          if (eduAiActive.has(user.uid) || Number(active.owned) > 0) throw new HttpError(429, '已有课表解析任务正在处理，请稍后重试');
          if (Number(active.total) + eduAiActive.size >= EDU_AI_ACTIVE_LIMIT) throw new HttpError(429, 'AI 解析繁忙，请稍后重试');
          checkEduAiRate(user.uid);
          eduAiActive.add(user.uid);
        });
        const disconnected = new AbortController();
        if (res.destroyed) disconnected.abort(new HttpError(499, '客户端已断开连接'));
        res.once('close', () => {
          if (!res.writableFinished) disconnected.abort(new HttpError(499, '客户端已断开连接'));
        });
        try {
          const signal = AbortSignal.any([eduAiShutdown.signal, disconnected.signal]);
          ok(res, await runEduAi(user.uid, raw, settings, limits, signal)); return;
        } finally {
          eduAiActive.delete(user.uid);
        }
      }
      throw new HttpError(404, '接口不存在');
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      if (error instanceof HttpError) {
        if (error.retryAfterSeconds) res.setHeader('Retry-After', error.retryAfterSeconds);
        fail(res, error.status, error.message, error.code);
      }
      else if (error?.code === 'ER_DUP_ENTRY') fail(res, 409, '该数据已被使用，请刷新后重试');
      else {
        console.error('api.exception', JSON.stringify({ requestId: traceId, type: error?.code || error?.name || 'Error' }));
        fail(res, 500, '服务器处理失败，请稍后重试');
      }
    }
  });
  let cleaning = null;
  const runCleanup = () => {
    if (cleaning) return;
    cleaning = (async () => {
      await cleanup(db);
      if (aiLogDays) {
        await db.run('DELETE FROM edu_ai_log WHERE created_at < ? ORDER BY created_at LIMIT 1000',
          [Date.now() - aiLogDays * 86400000]);
      }
    })().catch((error) => console.error('过期数据清理失败：' + (error.code || error.name)))
      .finally(() => { cleaning = null; });
  };
  const timer = setInterval(runCleanup, 3600000);
  if (aiLogDays) runCleanup();
  const eduAiCleanup = setInterval(() => {
    void db.run('DELETE FROM edu_ai_jobs WHERE expires_at <= ?', [Date.now()])
      .catch((error) => console.error('AI 任务清理失败：' + (error.code || error.name)));
  }, 60_000);
  timer.unref();
  eduAiCleanup.unref();
  const stopEduAi = () => {
    clearInterval(eduAiCleanup);
    eduAiShutdown.abort(new HttpError(503, 'AI 解析服务正在重启，请稍后重试'));
  };
  server.once('close', () => {
    clearInterval(timer);
    stopEduAi();
  });
  server.shutdown = async () => {
    clearInterval(timer);
    stopEduAi();
    if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (cleaning) await cleaning;
    await Promise.all(eduAiTasks);
    await db.close();
  };
  server.keepAliveTimeout = 5000;
  return server;
}

module.exports = { createApp };
