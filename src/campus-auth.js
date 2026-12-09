'use strict';

const crypto = require('node:crypto');
const { HttpError } = require('./http');
const { tokenHash } = require('./db');

const CLIENT = 'yunshu_time_android';
const REDIRECT = 'com.yunshu.timetable://oauth/callback';
const OPAQUE = /^[A-Za-z0-9_-]{43}$/;

function campusDeployment(env) {
  if (!env.CAMPUS_API_BASE_URL?.trim()) return { error: '云枢校园授权服务尚未配置' };
  let url;
  let ownOrigin;
  try {
    url = new URL(env.CAMPUS_API_BASE_URL);
    ownOrigin = env.PUBLIC_URL ? new URL(env.PUBLIC_URL).origin : null;
  } catch { return { error: '云枢校园授权服务配置无效' }; }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.href.length > 255 || url.origin === ownOrigin) {
    return { error: '云枢校园授权服务必须使用固定的 HTTPS 地址' };
  }
  return { issuer: url.href };
}

/** 授权方只来自部署环境；后台只控制开关，不读取历史地址配置。 */
async function resolveCampusSettings(env, db) {
  const saved = await db.get('SELECT value FROM app_settings WHERE setting_key = ?', ['campus.enabled']);
  const enabled = String(saved?.value ?? '1').trim() !== '0';
  const deployment = campusDeployment(env);
  return { ...deployment, enabled, configured: enabled && Boolean(deployment.issuer), source: deployment.issuer ? 'environment' : 'none' };
}

async function requireCampusIssuer(db, env) {
  const settings = await resolveCampusSettings(env, db);
  if (!settings.enabled) throw new HttpError(503, '云枢校园授权入口已停用');
  if (!settings.issuer) throw new HttpError(503, settings.error);
  return settings.issuer;
}

function client(form) {
  if (form.client_id !== CLIENT || form.redirect_uri !== REDIRECT) throw new HttpError(400, '不支持的授权应用或回调地址');
}

async function upstream(issuer, route, form) {
  let response;
  let body;
  try {
    response = await fetch(new URL(route, issuer), { method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(form), signal: AbortSignal.timeout(15000) });
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 65536) throw new Error('response too large');
      chunks.push(chunk);
    }
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch { throw new HttpError(502, '无法验证云枢校园授权，请重新发起授权'); }
  if (!response.ok || body?.code !== 1 || !body.data || typeof body.data !== 'object' || Array.isArray(body.data)) {
    throw new HttpError(response.status === 429 ? 429 : 403, '云枢校园授权未通过或已过期，请重新授权');
  }
  return body.data;
}

async function createCampusRequest(db, form, env, user = null) {
  const issuer = await requireCampusIssuer(db, env);
  client(form);
  if (form.code_challenge_method !== 'S256' || !OPAQUE.test(form.code_challenge || '') || !OPAQUE.test(form.state || '')) {
    throw new HttpError(400, '授权参数无效，请重新发起');
  }
  const data = await upstream(issuer, 'appAuth/request', { client_id: CLIENT, redirect_uri: REDIRECT,
    code_challenge: form.code_challenge, code_challenge_method: 'S256', state: form.state });
  if (typeof data.requestId !== 'string' || !OPAQUE.test(data.requestId)) throw new HttpError(502, '校园授权响应无效');
  const expiresIn = Number.isSafeInteger(data.expiresIn) && data.expiresIn > 0 ? Math.min(data.expiresIn, 300) : 300;
  await db.run('INSERT INTO campus_auth_requests(request_hash, issuer, challenge, uid, session_hash, expires_at) VALUES(?, ?, ?, ?, ?, ?)',
    [tokenHash(data.requestId), issuer, form.code_challenge, user?.uid || null, user?.token_hash || null, Date.now() + expiresIn * 1000]);
  return { requestId: data.requestId, expiresIn };
}

async function campusStatus(db, env, uid) {
  const issuer = await requireCampusIssuer(db, env);
  const row = await db.get('SELECT created_at FROM external_identities WHERE issuer = ? AND uid = ?', [issuer, uid]);
  return { bound: Boolean(row) };
}

async function exchangeCampusAuthorization(db, form, env, user = null) {
  const issuer = await requireCampusIssuer(db, env);
  client(form);
  if (!OPAQUE.test(form.request_id || '') || !OPAQUE.test(form.code || '') ||
      typeof form.code_verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(form.code_verifier)) {
    throw new HttpError(400, '授权凭证无效，请重新授权');
  }
  const challenge = crypto.createHash('sha256').update(form.code_verifier, 'ascii').digest('base64url');
  await db.transaction(async (tx) => {
    const pending = await tx.get('SELECT * FROM campus_auth_requests WHERE request_hash = ? FOR UPDATE', [tokenHash(form.request_id)]);
    if (!pending || pending.expires_at <= Date.now() || pending.issuer !== issuer ||
        (pending.uid || null) !== (user?.uid || null) || (pending.session_hash || null) !== (user?.token_hash || null) ||
        !crypto.timingSafeEqual(Buffer.from(pending.challenge), Buffer.from(challenge))) {
      throw new HttpError(403, '授权请求已失效或登录账号已变化，请重新发起');
    }
    await tx.run('DELETE FROM campus_auth_requests WHERE request_hash = ?', [tokenHash(form.request_id)]);
  });
  // The provider consumes the code and checks PKCE, account status and explicit consent.
  // A timeout has an unknown outcome: never retry this exchange automatically.
  const identity = await upstream(issuer, 'appAuth/token', { client_id: CLIENT, redirect_uri: REDIRECT,
    code: form.code, code_verifier: form.code_verifier });
  const subject = identity.uid ?? identity.userInfo?.uid;
  const campusToken = identity.token ?? identity.userInfo?.token;
  if (!Number.isSafeInteger(subject) || subject <= 0 || typeof campusToken !== 'string' || !campusToken ||
      campusToken.length > 4096 || (identity.userInfo?.uid !== undefined && identity.userInfo.uid !== subject)) {
    throw new HttpError(502, '云枢校园未返回有效的授权身份');
  }
  // Only this verified provider identity selects an account; never match names or phone numbers.
  // The campus token is deliberately neither stored nor returned to the client.
  return linkCampusIdentity(db, issuer, String(subject), user);
}

async function linkCampusIdentity(db, issuer, subject, user = null) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        if (user) {
          const active = await tx.get('SELECT u.* FROM users u JOIN sessions s ON s.uid = u.id WHERE u.id = ? AND s.token_hash = ? AND s.expires_at > ? FOR UPDATE',
            [user.uid, user.token_hash, Date.now()]);
          if (!active || active.disabled) throw new HttpError(403, '当前账号登录已失效，绑定未完成');
        }
        const linked = await tx.get('SELECT u.* FROM external_identities e JOIN users u ON u.id = e.uid WHERE e.issuer = ? AND e.subject = ?',
          [issuer, subject]);
        if (linked) {
          if (linked.disabled) throw new HttpError(403, '账号已停用');
          if (user && linked.id !== user.uid) throw new HttpError(409, '该云枢校园账号已绑定其他晚风课表账号');
          return { user: linked, created: false, bound: Boolean(user) };
        }
        let localUser;
        if (user) {
          if (await tx.get('SELECT uid FROM external_identities WHERE issuer = ? AND uid = ?', [issuer, user.uid])) {
            throw new HttpError(409, '当前晚风课表账号已绑定另一个云枢校园账号');
          }
          localUser = await tx.get('SELECT * FROM users WHERE id = ?', [user.uid]);
        } else {
          const name = '校园用户-' + crypto.randomBytes(16).toString('hex');
          const result = await tx.run('INSERT INTO users(name, created_at) VALUES(?, ?)', [name, Date.now()]);
          localUser = await tx.get('SELECT * FROM users WHERE id = ?', [result.insertId]);
        }
        await tx.run('INSERT INTO external_identities(issuer, subject, uid, created_at) VALUES(?, ?, ?, ?)', [issuer, subject, localUser.id, Date.now()]);
        return { user: localUser, created: !user, bound: Boolean(user) };
      });
    } catch (error) {
      // Only retry rolled-back local transactions; never repeat provider code exchange.
      if (attempt === 2 || !['ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK'].includes(error.code)) throw error;
    }
  }
}

module.exports = { resolveCampusSettings, createCampusRequest, exchangeCampusAuthorization, campusStatus, linkCampusIdentity };
