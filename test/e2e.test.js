'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const net = require('node:net');
const { DatabaseSync } = require('node:sqlite');
const mysql = require('mysql2/promise');
const { createApp } = require('../src/app');
const { createDatabase, tokenHash, isSupportedMysqlVersion } = require('../src/db');
const { hashPassword } = require('../src/auth');
const { linkCampusIdentity } = require('../src/campus-auth');
const { migrate, TABLES } = require('../src/migrate-sqlite');

const taskRoot = path.resolve(process.env.BREEZE_TEST_ROOT || 'E:/Codex/Workspace/breezetimetable-admin-default-20261126');
const ownsTaskDir = !process.env.BREEZE_TEST_DIR;
const taskDir = path.resolve(process.env.BREEZE_TEST_DIR || path.join(taskRoot, 'test-output', 'run-' + process.pid + '-' + crypto.randomBytes(4).toString('hex')));
if (!path.isAbsolute(taskDir) || !taskDir.toLowerCase().startsWith(taskRoot.toLowerCase() + path.sep)) {
  throw new Error('测试输出必须放在 E:\\Codex\\Workspace 下的本任务隔离目录');
}
const testEnv = {
  NODE_ENV: 'test', DB_HOST: process.env.TEST_DB_HOST || '127.0.0.1', DB_PORT: process.env.TEST_DB_PORT || '13317',
  DB_USER: process.env.TEST_DB_USER || 'breeze_test_app', DB_PASSWORD: process.env.TEST_DB_PASSWORD || 'isolated-test-mysql-password',
  DB_NAME: 'breeze_e2e_' + process.pid + '_' + crypto.randomBytes(4).toString('hex'),
  DB_POOL_SIZE: '12', ADMIN_PASSWORD: 'migration-test-admin-password-2026',
  PUBLIC_URL: 'http://127.0.0.1:8080/', BOOTSTRAP_NAME: 'owner',
  BOOTSTRAP_PASSWORD: 'correct-horse-battery', AI_API_KEY: '', UNIVERIFY_VERIFY_URL: '', CAMPUS_API_BASE_URL: ''
};
let adminConnection;
let db;
let server;
const auxiliaryDatabases = [];
let base;
const tokens = {};

function payload(name = '高等数学') {
  return JSON.stringify({ sections: ['第1节', '第2节'], currentWeek: 1, maxWeek: 20, startDate: '2026-09-07',
    allTimetables: { 1: [[{ name, teacher: '张老师', location: 'A101', remark: '带课本', nativeStartSection: 1, nativeEndSection: 2 }, null, null, null, null, null, null], [null, null, null, null, null, null, null]] } });
}

async function createIsolatedDatabase(name) {
  await adminConnection.query('CREATE DATABASE ' + name + ' CHARACTER SET utf8mb4 COLLATE utf8mb4_bin');
  await adminConnection.query('GRANT ALL PRIVILEGES ON ' + name + '.* TO \'breeze_test_app\'@\'127.0.0.1\'');
  auxiliaryDatabases.push(name);
}

async function call(route, { method = 'GET', token, fields, query, raw, headers = {} } = {}) {
  const suffix = query ? `?${new URLSearchParams(query)}` : '';
  const body = raw === undefined && fields ? new URLSearchParams(fields).toString() : raw;
  const response = await fetch(`${base}${route}${suffix}`, { method, body,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      ...(token ? { token, Authorization: `Bearer ${token}` } : {}), ...headers } });
  return { status: response.status, body: await response.json() };
}

async function login(name, password) {
  const response = await call('/typechoUsers/userLogin', { method: 'POST', fields: { params: JSON.stringify({ name, password, app: 'timetable' }) } });
  assert.equal(response.status, 200);
  assert.equal(response.body.code, 1);
  assert.ok(response.body.data.token);
  return response.body.data;
}

test.before(async () => {
  fs.mkdirSync(taskDir, { recursive: true });
  const adminOptions = { host: testEnv.DB_HOST, port: Number(testEnv.DB_PORT), user: process.env.TEST_DB_ADMIN_USER || 'breeze_test_admin', password: process.env.TEST_DB_ADMIN_PASSWORD || 'isolated-test-admin-password' };
  adminConnection = await mysql.createConnection(adminOptions);
  await createIsolatedDatabase(testEnv.DB_NAME);
  db = await createDatabase(testEnv, { initialize: true });
  server = await createApp({ db, env: testEnv });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await server.shutdown();
  if (adminConnection) {
    for (const name of auxiliaryDatabases) await adminConnection.query('DROP DATABASE IF EXISTS ' + name);
    await adminConnection.end();
  }
  if (ownsTaskDir && fs.existsSync(taskDir)) fs.rmSync(taskDir, { recursive: true, force: true });
});

test('MySQL 5.7.44 metadata accepts source builds and rejects other versions and forks', () => {
  for (const info of [
    { version: '5.7.44', comment: 'MySQL Community Server (GPL)' },
    { version: '5.7.44-log', comment: 'Source distribution' },
    { version: '5.7.44', comment: 'Source distribution' },
    { version: '5.7.44-log', comment: 'MySQL Community Server (GPL)' }
  ]) assert.equal(isSupportedMysqlVersion(info), true, JSON.stringify(info));
  for (const info of [
    null, {}, { version: '5.7.44', comment: null },
    { version: '5.7.43', comment: 'Source distribution' },
    { version: '5.7.440', comment: 'Source distribution' },
    { version: '8.0.44', comment: 'MySQL Community Server (GPL)' },
    { version: '5.7.44-MariaDB', comment: 'Source distribution' },
    { version: '5.7.44-Percona', comment: 'Source distribution' },
    { version: '5.7.44', comment: 'MariaDB Server' },
    { version: '5.7.44', comment: 'Percona Server (GPL)' },
    { version: '5.7.44', comment: 'Source distribution Percona' },
    { version: '5.7.44', comment: 'Unknown distribution' }
  ]) assert.equal(isSupportedMysqlVersion(info), false, JSON.stringify(info));
});

test('health and independently owned application configuration', async () => {
  const root = await call('/');
  assert.equal(root.body.data.status, 'running');
  const health = await call('/health');
  assert.equal(health.body.data.status, 'ok');
  const config = await call('/system/app', { query: { key: 'ebBPeQnm' } });
  assert.equal(config.body.data.name, '晚风课表');
  assert.equal(config.body.data.keyKey, 'ebBPeQnm');
  await db.run('INSERT INTO app_settings(setting_key, value, updated_at) VALUES(?, ?, ?), (?, ?, ?)',
    ['name', '云枢课表', Date.now(), 'description', '云枢课表帮助你管理课程与考试', Date.now()]);
  const legacyConfig = await call('/system/app', { query: { key: 'ebBPeQnm' } });
  assert.equal(legacyConfig.body.data.name, '晚风课表');
  assert.equal(legacyConfig.body.data.description, '晚风课表帮助你管理课程与考试');
  await db.run("DELETE FROM app_settings WHERE setting_key IN ('name', 'description')");
  assert.equal((await call('/system/app', { query: { key: 'wrong' } })).status, 404);
});

test('password login rejects bad input and creates isolated sessions', async () => {
  assert.equal((await call('/typechoUsers/userLogin', { method: 'POST', fields: { params: JSON.stringify({ name: 'owner', password: 'incorrect' }) } })).status, 403);
  const owner = await login('owner', 'correct-horse-battery');
  tokens.owner = owner.token;
  assert.equal(owner.uid, 1);
  await db.run('INSERT INTO users(name, password_hash, created_at) VALUES(?, ?, ?)', ['other', null, Date.now()]);
  await db.run('INSERT INTO sessions(token_hash, uid, expires_at, created_at) VALUES(?, ?, ?, ?)',
    [tokenHash('other-session-token-that-is-long-enough'), 2, Date.now() + 86400000, Date.now()]);
  tokens.other = 'other-session-token-that-is-long-enough';
  const status = await call('/typechoUsers/userStatus', { method: 'POST', token: tokens.owner, fields: { token: tokens.owner } });
  assert.equal(status.body.data.name, 'owner');
});

test('backup, restore, optimistic conflict and forced overwrite', async () => {
  assert.equal((await call('/timetable/get', { token: tokens.owner })).status, 404);
  const first = await call('/timetable/sync', { method: 'POST', token: tokens.owner, fields: { params: payload() } });
  assert.equal(first.body.code, 1);
  assert.ok(first.body.updatedAt > 0);
  assert.ok(Number.isInteger(first.body.updatedAt) && first.body.updatedAt < 10_000_000_000);
  const stale = await call('/timetable/sync', { method: 'POST', token: tokens.owner, fields: { params: payload(), baseUpdatedAt: '0' } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.cloudUpdatedAt, first.body.updatedAt);
  const overwrite = await call('/timetable/sync', { method: 'POST', token: tokens.owner,
    fields: { params: payload('线性代数'), baseUpdatedAt: String(stale.body.cloudUpdatedAt) } });
  assert.equal(overwrite.body.code, 1);
  const restored = await call('/timetable/get', { token: tokens.owner });
  assert.equal(JSON.parse(restored.body.data.data).allTimetables[1][0][0].name, '线性代数');
  assert.equal(restored.body.data.updated, overwrite.body.updatedAt);
});

test('cross-account data isolation and classmates aggregation', async () => {
  const other = await call('/timetable/get', { token: tokens.other });
  assert.equal(other.status, 404);
  const classmates = await call('/timetable/classmates', { token: tokens.other,
    query: { courseName: '线性代数', sectionLabel: '第1-2节', teacher: '张老师' } });
  assert.equal(classmates.body.data.count, 1);
  const own = await call('/timetable/classmates', { token: tokens.owner,
    query: { courseName: '线性代数', sectionLabel: '第1-2节', teacher: '张老师' } });
  assert.equal(own.body.data.count, 0);
  const anonymous = await call('/timetable/classmates', { query: { courseName: '线性代数', sectionLabel: '第1节', teacher: '张老师' } });
  assert.equal(anonymous.body.data.count, 0);
  const anonymousRange = await call('/timetable/classmates', { query: { courseName: '线性代数', sectionLabel: '第1-2节', teacher: '张老师' } });
  assert.equal(anonymousRange.body.data.count, 1);
});

test('simultaneous writes against one base version allow one commit and report one conflict', async () => {
  const current = await call('/timetable/get', { token: tokens.owner });
  const baseUpdatedAt = current.body.data.updated;
  const attempts = await Promise.all([
    call('/timetable/sync', { method: 'POST', token: tokens.owner, fields: { params: payload('并发版本甲'), baseUpdatedAt } }),
    call('/timetable/sync', { method: 'POST', token: tokens.owner, fields: { params: payload('并发版本乙'), baseUpdatedAt } })
  ]);
  assert.deepEqual(attempts.map((result) => result.status).sort(), [200, 409]);
  const restored = await call('/timetable/get', { token: tokens.owner });
  assert.ok(['并发版本甲', '并发版本乙'].includes(JSON.parse(restored.body.data.data).allTimetables[1][0][0].name));
});

test('share creation is public, import is exact, and accounts cannot read each other backups', async () => {
  const share = await call('/timetable/shareCode', { method: 'POST', fields: { params: payload('大学英语') } });
  assert.equal(share.body.code, 1);
  assert.match(share.body.data.shareCode, /^[A-Z0-9]{6}$/);
  const imported = await call('/timetable/importCode', { query: { shareCode: share.body.data.shareCode.toLowerCase() } });
  assert.equal(JSON.parse(imported.body.data.data).allTimetables[1][0][0].name, '大学英语');
  assert.equal((await call('/timetable/importCode', { query: { shareCode: '000000' } })).status, 404);
  assert.equal((await call('/timetable/importCode', { query: { shareCode: 'bad' } })).status, 400);
});

test('push binding supports rotation, unbinding and logout', async () => {
  const bound = await call('/typechoUsers/setClientId', { method: 'POST', token: tokens.owner,
    fields: { token: tokens.owner, clientId: 'cid-owner', previousClientId: '', pushDisplayVersion: '2', appType: 'timetable' } });
  assert.equal(bound.body.pushAppType, 'timetable');
  const rotated = await call('/typechoUsers/setClientId', { method: 'POST', token: tokens.owner,
    fields: { token: tokens.owner, clientId: 'cid-new', previousClientId: 'cid-owner', pushDisplayVersion: '2', appType: 'timetable' } });
  assert.equal(rotated.body.code, 1);
  const unbound = await call('/typechoUsers/setClientId', { method: 'POST', token: tokens.owner,
    fields: { token: tokens.owner, clientId: '', previousClientId: 'cid-new', pushDisplayVersion: '2', appType: 'timetable' } });
  assert.equal(unbound.body.code, 1);
  const logout = await call('/typechoUsers/signOut', { method: 'POST', token: tokens.owner, fields: { token: tokens.owner, appType: 'timetable' } });
  assert.equal(logout.body.code, 1);
  assert.equal((await call('/timetable/get', { token: tokens.owner })).status, 401);
  assert.equal((await call('/typechoUsers/signOut', { method: 'POST', token: tokens.owner, fields: { token: tokens.owner } })).status, 401);
});

test('malformed requests and unconfigured external integrations fail explicitly', async () => {
  const fresh = await login('owner', 'correct-horse-battery');
  assert.equal((await call('/timetable/sync', { method: 'POST', token: fresh.token, raw: 'params=%7Bbad' })).status, 400);
  assert.equal((await call('/timetable/sync', { method: 'POST', token: fresh.token, raw: 'params=%7B%7D&params=%7B%7D' })).status, 400);
  assert.equal((await call('/timetable/sync', { method: 'POST', token: fresh.token, raw: '{}', headers: { 'Content-Type': 'application/json' } })).status, 415);
  assert.equal((await call('/timetable/sync', { method: 'POST', token: fresh.token, fields: { params: '{}' } })).status, 409);
  assert.equal((await call('/timetable/sync', { method: 'POST', token: fresh.token, fields: { params: '{}', baseUpdatedAt: '-1' } })).status, 400);
  assert.equal((await call('/sms/sendCode', { method: 'POST', fields: { phone: '+8613800000000' } })).status, 503);
  assert.equal((await call('/typechoUsers/phoneLogin', { method: 'POST', fields: { phone: '+8613800000000', code: '123456' } })).status, 403);
  assert.equal((await call('/gpt/aiSuggest', { method: 'POST', token: fresh.token, fields: { token: fresh.token, scene: 'timetable', context: '<table></table>' } })).status, 503);
  assert.equal((await call('/typechoUsers/univerifyLogin', { method: 'POST', fields: { access_token: 'a', openid: 'b' } })).status, 503);
  assert.equal((await call('/appAuth/request', { method: 'POST', fields: {} })).status, 503);
  assert.equal((await call('/appAuth/token', { method: 'POST', fields: {} })).status, 503);
  assert.equal((await call('/account/campus')).status, 401);
  assert.equal((await call('/account/campus/bind', { method: 'POST', fields: {} })).status, 401);
  assert.equal((await call('/account/campus', { token: fresh.token })).status, 503);
  assert.equal((await call('/exam/myExams', { token: fresh.token })).body.data.list.length, 0);
  assert.equal((await call('/userRelation/myRelation', { token: fresh.token })).body.data.hasRelation, false);
  assert.equal((await call('/userRelation/partnerTimetable', { token: fresh.token })).status, 404);
  assert.equal((await call('/does-not-exist', { token: fresh.token })).status, 404);
});

test('real MySQL identity resolution: independent accounts, repeat login, binding conflicts and concurrency', async () => {
  // This exercises actual SQL transactions, not third-party authorization. These are isolated test identities.
  const issuer = 'https://campus-identity-integration.invalid/';
  const before = (await db.get('SELECT COUNT(*) AS count FROM users')).count;
  const first = await linkCampusIdentity(db, issuer, '1');
  assert.equal(first.created, true);
  assert.notEqual(first.user.id, 1, 'a campus UID equal to a local UID must not reuse the local account');
  assert.equal(first.user.password_hash, null);
  assert.equal(first.user.phone, null);
  const repeat = await linkCampusIdentity(db, issuer, '1');
  assert.equal(repeat.created, false);
  assert.equal(repeat.user.id, first.user.id);
  const concurrent = await Promise.all(Array.from({ length: 10 }, () => linkCampusIdentity(db, issuer, 'concurrent-subject')));
  assert.equal(new Set(concurrent.map((item) => item.user.id)).size, 1);
  assert.equal(concurrent.filter((item) => item.created).length, 1);
  assert.equal((await db.get('SELECT COUNT(*) AS count FROM users')).count, before + 2);

  const owner = await login('owner', 'correct-horse-battery');
  const localSession = { uid: owner.uid, token_hash: tokenHash(owner.token) };
  const linked = await linkCampusIdentity(db, issuer, 'explicit-owner-binding', localSession);
  assert.equal(linked.created, false);
  assert.equal(linked.user.id, owner.uid);
  assert.equal((await linkCampusIdentity(db, issuer, 'explicit-owner-binding')).user.id, owner.uid);
  assert.equal((await linkCampusIdentity(db, issuer, 'explicit-owner-binding', localSession)).bound, true);
  await assert.rejects(linkCampusIdentity(db, issuer, '1', localSession), (error) => error.status === 409);
  await assert.rejects(linkCampusIdentity(db, issuer, 'another-campus-account', localSession), (error) => error.status === 409);
  await assert.rejects(linkCampusIdentity(db, issuer, 'revoked-session-subject', { uid: owner.uid, token_hash: tokenHash('revoked') }),
    (error) => error.status === 403);
  await db.run('UPDATE users SET disabled = 1 WHERE id = ?', [first.user.id]);
  await assert.rejects(linkCampusIdentity(db, issuer, '1'), (error) => error.status === 403);
  await db.run('UPDATE users SET disabled = 0 WHERE id = ?', [first.user.id]);
  assert.equal((await db.get('SELECT COUNT(*) AS count FROM users')).count, before + 2, 'rejected bindings must not create accounts');
  const lateBindingSession = await login('owner', 'correct-horse-battery');
  const lateBindingUser = { uid: owner.uid, token_hash: tokenHash(lateBindingSession.token) };
  const raceSubject = 'racing-first-login-and-binding';
  const race = await Promise.allSettled([linkCampusIdentity(db, issuer, raceSubject), linkCampusIdentity(db, issuer, raceSubject, lateBindingUser)]);
  const resolved = await db.get('SELECT uid FROM external_identities WHERE issuer = ? AND subject = ?', [issuer, raceSubject]);
  assert.ok(resolved);
  assert.equal(race[0].status, 'fulfilled');
  assert.equal(race[0].value.user.id, resolved.uid);
  if (race[1].status === 'rejected') assert.equal(race[1].reason.status, 409);
  else assert.equal(race[1].value.user.id, resolved.uid);
  await db.run('DELETE FROM external_identities WHERE issuer = ? AND subject = ?', [issuer, raceSubject]);
  if (resolved.uid !== owner.uid) await db.run('DELETE FROM users WHERE id = ?', [resolved.uid]);
  const backup = await call('/timetable/get', { token: owner.token });
  assert.equal(backup.status, 200);
  assert.equal(backup.body.data.data, (await db.get('SELECT payload FROM timetables WHERE uid = ?', [owner.uid])).payload);
  await db.run('DELETE FROM external_identities WHERE issuer = ?', [issuer]);
  await db.run('DELETE FROM users WHERE id IN (?, ?)', [first.user.id, concurrent[0].user.id]);
});

test('configured campus HTTP endpoints reject forged, replayed and cross-session requests before contacting provider', async () => {
  const issuer = 'https://campus-identity-integration.invalid/';
  const instance = await createApp({ env: { ...testEnv, BOOTSTRAP_NAME: '', BOOTSTRAP_PASSWORD: '', CAMPUS_API_BASE_URL: issuer } });
  await new Promise((resolve) => instance.listen(0, '127.0.0.1', resolve));
  const endpoint = 'http://127.0.0.1:' + instance.address().port;
  const owner = await login('owner', 'correct-horse-battery');
  const secondOwnerSession = await login('owner', 'correct-horse-battery');
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const requestId = crypto.randomBytes(32).toString('base64url');
  const fields = { client_id: 'yunshu_time_android', redirect_uri: 'com.yunshu.timetable://oauth/callback',
    request_id: requestId, code: crypto.randomBytes(32).toString('base64url'), code_verifier: verifier };
  async function post(route, values, token) {
    return fetch(endpoint + route, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(token ? { token } : {}) },
      body: new URLSearchParams(values) });
  }
  try {
    assert.equal((await post('/appAuth/request', {})).status, 400);
    assert.equal((await post('/appAuth/request', { ...fields, code_challenge: challenge, code_challenge_method: 'plain', state: requestId })).status, 400);
    assert.equal((await post('/appAuth/token', { ...fields, redirect_uri: 'https://attacker.invalid/' })).status, 400);
    assert.equal((await post('/appAuth/token', fields)).status, 403);
    await db.run('INSERT INTO campus_auth_requests(request_hash, issuer, challenge, uid, session_hash, expires_at) VALUES(?, ?, ?, ?, ?, ?)',
      [tokenHash(requestId), issuer, challenge, owner.uid, tokenHash(owner.token), Date.now() + 60000]);
    assert.equal((await post('/appAuth/token', fields)).status, 403, 'a binding request must never become a login');
    assert.equal((await post('/account/campus/bind', fields, tokens.other)).status, 403, 'another account cannot consume the request');
    assert.equal((await post('/account/campus/bind', fields, secondOwnerSession.token)).status, 403, 'another session of the same account must reauthorize');
    assert.equal((await post('/account/campus/bind', { ...fields, code_verifier: crypto.randomBytes(32).toString('base64url') }, owner.token)).status, 403);
    assert.ok(await db.get('SELECT request_hash FROM campus_auth_requests WHERE request_hash = ?', [tokenHash(requestId)]));
    await db.run('UPDATE campus_auth_requests SET expires_at = ? WHERE request_hash = ?', [Date.now() - 1, tokenHash(requestId)]);
    assert.equal((await post('/account/campus/bind', fields, owner.token)).status, 403);
    const status = await fetch(endpoint + '/account/campus', { headers: { token: owner.token } });
    assert.equal(status.status, 200);
    assert.equal((await status.json()).data.bound, false);
  } finally {
    await db.run('DELETE FROM campus_auth_requests WHERE request_hash = ?', [tokenHash(requestId)]);
    await instance.shutdown();
  }
});

test('admin UI, separate authentication, configuration and account administration', async () => {
  assert.equal((await fetch(`${base}/admin/`, { redirect: 'manual' })).status, 308);
  assert.equal((await call('/admin/api/overview')).status, 401);
  assert.equal((await call('/admin/api/login', { method: 'POST', fields: { name: 'admin', password: 'wrong' } })).status, 403);
  assert.equal((await call('/admin/api/login', { method: 'POST', fields: { name: 'admin', password: testEnv.ADMIN_PASSWORD } })).body.code, 1);
  const loginResponse = await call('/admin/api/login', { method: 'POST', fields: { name: 'admin', password: testEnv.ADMIN_PASSWORD } });
  const adminToken = loginResponse.body.data.token;
  assert.ok(adminToken);
  const headers = { 'X-Admin-Token': adminToken };
  const overview = await call('/admin/api/overview', { headers });
  assert.equal(overview.body.data.users, 2);
  assert.equal(overview.body.data.backups, 1);
  const users = await call('/admin/api/users', { headers, query: { q: 'owner', page: 1 } });
  assert.equal(users.body.data.rows.length, 1);
  const uid = users.body.data.rows[0].id;
  assert.equal((await call('/admin/api/users/update', { method: 'POST', headers, fields: { uid, disabled: '1', csrf: 'wrong' } })).status, 403);
  assert.equal((await call('/admin/api/overview', { headers: { 'X-Admin-Token': tokens.other } })).status, 401);
  const config = { name: '晚风课表', description: '管理后台配置验证', website: 'https://example.com/', logo: '', mail: 'admin@example.com', version: '1.0.1', versionCode: '1002', versionIntro: '管理后台', androidUrl: 'https://example.com/app.apk' };
  assert.equal((await call('/admin/api/config', { method: 'POST', headers, fields: { ...config, csrf: adminToken } })).body.code, 1);
  const remoteConfig = await call('/system/app', { query: { key: 'ebBPeQnm' } });
  assert.equal(remoteConfig.body.data.versionCode, 1002);
  assert.equal(remoteConfig.body.data.description, '管理后台配置验证');
  const fresh = await login('owner', 'correct-horse-battery');
  assert.equal((await call('/admin/api/users/update', { method: 'POST', headers, fields: { uid, disabled: '1', csrf: adminToken } })).body.code, 1);
  assert.equal((await call('/timetable/get', { token: fresh.token })).status, 401);
  assert.equal((await call('/admin/api/users/update', { method: 'POST', headers, fields: { uid, disabled: '0', csrf: adminToken } })).body.code, 1);
  const shares = await call('/admin/api/shares', { headers });
  const code = shares.body.data.rows[0].code;
  assert.equal((await call('/admin/api/shares/revoke', { method: 'POST', headers, fields: { code, csrf: adminToken } })).body.code, 1);
  assert.equal((await call('/timetable/importCode', { query: { shareCode: code } })).status, 404);
  assert.equal((await call('/admin/api/logout', { method: 'POST', headers, fields: { csrf: adminToken } })).body.code, 1);
  assert.equal((await call('/admin/api/overview', { headers })).status, 401);
});

test('default admin password is enforced until changed and invalidates other admin sessions', async () => {
  const databaseName = 'breeze_default_admin_' + process.pid + '_' + crypto.randomBytes(3).toString('hex');
  await createIsolatedDatabase(databaseName);
  const defaultEnv = { ...testEnv, NODE_ENV: 'production', DB_NAME: databaseName };
  delete defaultEnv.ADMIN_PASSWORD;
  const defaultDb = await createDatabase(defaultEnv, { initialize: true });
  const defaultServer = await createApp({ db: defaultDb, env: defaultEnv });
  await new Promise((resolve) => defaultServer.listen(0, '127.0.0.1', resolve));
  const defaultBase = 'http://127.0.0.1:' + defaultServer.address().port;
  const request = async (route, { method = 'GET', token, fields } = {}) => {
    const response = await fetch(defaultBase + route, { method,
      headers: { ...(fields ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}), ...(token ? { 'X-Admin-Token': token } : {}) },
      body: fields ? new URLSearchParams({ csrf: token || '', ...fields }) : undefined });
    return { status: response.status, body: await response.json() };
  };
  try {
    assert.equal((await request('/admin/api/password', { method: 'POST', fields: { currentPassword: '123456', newPassword: 'new-admin-password-2026', confirmPassword: 'new-admin-password-2026' } })).status, 401);
    assert.equal((await request('/admin/api/login', { method: 'POST', fields: { name: 'admin', password: 'wrong' } })).status, 403);
    const firstLogin = await request('/admin/api/login', { method: 'POST', fields: { name: 'admin', password: '123456' } });
    assert.equal(firstLogin.body.data.mustChangePassword, true);
    const firstToken = firstLogin.body.data.token;
    const secondLogin = await request('/admin/api/login', { method: 'POST', fields: { name: 'admin', password: '123456' } });
    const secondToken = secondLogin.body.data.token;
    assert.equal((await request('/admin/api/overview', { token: firstToken })).status, 403);
    assert.equal((await request('/admin/api/password', { method: 'POST', token: firstToken, fields: { currentPassword: '123456', newPassword: 'new-admin-password-2026', confirmPassword: 'new-admin-password-2026', csrf: 'wrong' } })).status, 403);
    assert.equal((await request('/admin/api/password', { method: 'POST', token: firstToken, fields: { currentPassword: 'wrong', newPassword: 'new-admin-password-2026', confirmPassword: 'new-admin-password-2026' } })).status, 403);
    assert.equal((await request('/admin/api/password', { method: 'POST', token: firstToken, fields: { currentPassword: '123456', newPassword: 'short', confirmPassword: 'short' } })).status, 400);
    assert.equal((await request('/admin/api/password', { method: 'POST', token: firstToken, fields: { currentPassword: '123456', newPassword: 'new-admin-password-2026', confirmPassword: 'other-admin-password-2026' } })).status, 400);
    assert.equal((await request('/admin/api/password', { method: 'POST', token: firstToken, fields: { currentPassword: '123456', newPassword: '123456', confirmPassword: '123456' } })).status, 400);
    const changed = await request('/admin/api/password', { method: 'POST', token: firstToken, fields: { currentPassword: '123456', newPassword: 'new-admin-password-2026', confirmPassword: 'new-admin-password-2026' } });
    assert.equal(changed.status, 200);
    assert.equal((await request('/admin/api/overview', { token: firstToken })).status, 200);
    assert.equal((await request('/admin/api/overview', { token: secondToken })).status, 401);
    assert.equal((await request('/admin/api/login', { method: 'POST', fields: { name: 'admin', password: '123456' } })).status, 403);
    const newLogin = await request('/admin/api/login', { method: 'POST', fields: { name: 'admin', password: 'new-admin-password-2026' } });
    assert.equal(newLogin.status, 200);
    assert.equal(newLogin.body.data.mustChangePassword, false);
    assert.equal((await request('/admin/api/password', { method: 'POST', token: firstToken, fields: { currentPassword: 'new-admin-password-2026', newPassword: 'new-admin-password-2026', confirmPassword: 'new-admin-password-2026' } })).status, 400);
    const reopened = await createDatabase({ ...defaultEnv, ADMIN_PASSWORD: '123456' });
    await reopened.close();
    assert.equal((await request('/admin/api/login', { method: 'POST', fields: { name: 'admin', password: '123456' } })).status, 403);
    assert.equal((await request('/admin/api/login', { method: 'POST', fields: { name: 'admin', password: 'new-admin-password-2026' } })).status, 200);
    const boundaryToken = newLogin.body.data.token;
    assert.equal((await request('/admin/api/password', { method: 'POST', token: boundaryToken, fields: { currentPassword: 'new-admin-password-2026', newPassword: 'a'.repeat(1025), confirmPassword: 'a'.repeat(1025) } })).status, 400);
    const unicodePassword = '密'.repeat(1024);
    assert.equal((await request('/admin/api/password', { method: 'POST', token: boundaryToken, fields: { currentPassword: 'new-admin-password-2026', newPassword: unicodePassword, confirmPassword: unicodePassword } })).status, 200);
    assert.equal((await request('/admin/api/password', { method: 'POST', token: boundaryToken, fields: { currentPassword: unicodePassword, newPassword: 'new-admin-password-2026', confirmPassword: 'new-admin-password-2026' } })).status, 200);
  } finally {
    await defaultServer.shutdown();
    auxiliaryDatabases.splice(auxiliaryDatabases.indexOf(databaseName), 1);
    await adminConnection.query('DROP DATABASE IF EXISTS ' + databaseName);
  }
});

test('SQLite migration preserves source data and refuses a non-empty MySQL target', async () => {
  const sourceFile = path.join(taskDir, 'sqlite-migration-' + process.pid + '-' + crypto.randomBytes(4).toString('hex') + '.sqlite');
  const fixture = new DatabaseSync(sourceFile);
  fixture.exec('PRAGMA foreign_keys = ON');
  fixture.exec([
    'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, password_hash TEXT, phone TEXT UNIQUE, disabled INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)',
    'CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, uid INTEGER NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)',
    'CREATE TABLE sms_codes (phone TEXT PRIMARY KEY, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_sent_at INTEGER NOT NULL)',
    'CREATE TABLE timetables (uid INTEGER PRIMARY KEY REFERENCES users(id), payload TEXT NOT NULL, updated_at INTEGER NOT NULL)',
    'CREATE TABLE shares (code TEXT PRIMARY KEY, uid INTEGER REFERENCES users(id), payload TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)',
    'CREATE TABLE push_bindings (uid INTEGER NOT NULL REFERENCES users(id), client_id TEXT NOT NULL UNIQUE, app_type TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(uid, app_type))',
    'CREATE TABLE admins (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, created_at INTEGER NOT NULL)',
    'CREATE TABLE admin_sessions (token_hash TEXT PRIMARY KEY, admin_id INTEGER NOT NULL REFERENCES admins(id), expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)',
    'CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)'
  ].join(';'));
  const at = 1790000000;
  const payloadJson = JSON.stringify({ allTimetables: { 1: [[{ name: '保留课程', teacher: '教师甲' }]] } });
  const statements = [
    ['users', '(id, name, password_hash, phone, disabled, created_at) VALUES(?, ?, ?, ?, ?, ?)', [41, '迁移用户', hashPassword('legacy-password'), '+8613800000000', 0, at]],
    ['sessions', '(token_hash, uid, expires_at, created_at) VALUES(?, ?, ?, ?)', [tokenHash('legacy-user-session-token-123'), 41, at + 86400, at]],
    ['sms_codes', '(phone, code_hash, expires_at, attempts, last_sent_at) VALUES(?, ?, ?, ?, ?)', ['+8613800000001', tokenHash('481206'), at + 300, 2, at]],
    ['timetables', '(uid, payload, updated_at) VALUES(?, ?, ?)', [41, payloadJson, at]],
    ['shares', '(code, uid, payload, expires_at, created_at) VALUES(?, ?, ?, ?, ?)', ['AB12CD', 41, payloadJson, at + 86400, at]],
    ['push_bindings', '(uid, client_id, app_type, updated_at) VALUES(?, ?, ?, ?)', [41, 'legacy-client-41', 'timetable', at]],
    ['admins', '(id, name, password_hash, created_at) VALUES(?, ?, ?, ?)', [7, 'legacy-admin', hashPassword('legacy-admin-password'), at]],
    ['admin_sessions', '(token_hash, admin_id, expires_at, created_at) VALUES(?, ?, ?, ?)', [tokenHash('legacy-admin-session-token-123'), 7, at + 86400, at]],
    ['app_settings', '(key, value, updated_at) VALUES(?, ?, ?)', ['name', '迁移应用名', at]]
  ];
  for (const [table, columns, values] of statements) fixture.prepare('INSERT INTO ' + table + ' ' + columns).run(...values);
  fixture.close();
  const before = crypto.createHash('sha256').update(fs.readFileSync(sourceFile)).digest('hex');
  const migrationEnv = { ...testEnv, DB_NAME: 'breeze_migration_' + process.pid + '_' + crypto.randomBytes(3).toString('hex') };
  await createIsolatedDatabase(migrationEnv.DB_NAME);
  try {
    const schema = await createDatabase(migrationEnv, { initialize: true, bootstrap: false });
    await schema.close();
    const counts = await migrate(sourceFile, migrationEnv);
    assert.equal(Object.values(counts).reduce((sum, value) => sum + value, 0), TABLES.length);
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(sourceFile)).digest('hex'), before);
    const migrated = await createDatabase(migrationEnv, { bootstrap: false });
    try {
      assert.deepEqual(await migrated.get('SELECT id, name, phone, created_at FROM users WHERE id = 41'),
        { id: 41, name: '迁移用户', phone: '+8613800000000', created_at: at });
      assert.equal((await migrated.get('SELECT payload FROM timetables WHERE uid = 41')).payload, payloadJson);
      assert.equal((await migrated.get('SELECT setting_key, value FROM app_settings WHERE setting_key = ?', ['name'])).value, '迁移应用名');
      assert.equal((await migrated.get('SELECT password_hash FROM admins WHERE id = 7')).password_hash !== null, true);
    } finally {
      await migrated.close();
    }
  } finally {
    auxiliaryDatabases.splice(auxiliaryDatabases.indexOf(migrationEnv.DB_NAME), 1);
    await adminConnection.query('DROP DATABASE IF EXISTS ' + migrationEnv.DB_NAME);
  }

  const occupiedEnv = { ...testEnv, DB_NAME: 'breeze_occupied_' + process.pid + '_' + crypto.randomBytes(3).toString('hex') };
  await createIsolatedDatabase(occupiedEnv.DB_NAME);
  try {
    const occupied = await createDatabase(occupiedEnv, { initialize: true, bootstrap: false });
    await occupied.run('INSERT INTO users(id, name, created_at) VALUES(?, ?, ?)', [99, 'existing', at]);
    await occupied.close();
    await assert.rejects(migrate(sourceFile, occupiedEnv), /MySQL 目标表必须为空：users/);
    const verifyOccupied = await createDatabase(occupiedEnv, { bootstrap: false });
    try {
      assert.equal((await verifyOccupied.get('SELECT COUNT(*) AS count FROM users')).count, 1);
      assert.equal((await verifyOccupied.get('SELECT COUNT(*) AS count FROM admins')).count, 0);
    } finally {
      await verifyOccupied.close();
    }
  } finally {
    auxiliaryDatabases.splice(auxiliaryDatabases.indexOf(occupiedEnv.DB_NAME), 1);
    await adminConnection.query('DROP DATABASE IF EXISTS ' + occupiedEnv.DB_NAME);
    fs.rmSync(sourceFile, { force: true });
  }
});

test('production database init and API survive removal of bootstrap secrets and process restart', async () => {
  const databaseName = 'breeze_runtime_' + process.pid + '_' + crypto.randomBytes(4).toString('hex');
  await createIsolatedDatabase(databaseName);
  const childEnv = {
    ...process.env,
    NODE_ENV: 'production', DB_HOST: testEnv.DB_HOST, DB_PORT: testEnv.DB_PORT,
    DB_USER: testEnv.DB_USER, DB_PASSWORD: testEnv.DB_PASSWORD, DB_NAME: databaseName,
    DB_POOL_SIZE: '5', HOST: '127.0.0.1', PUBLIC_URL: 'https://api.example.test/',
    ADMIN_PASSWORD: 'runtime-admin-password-2026-long',
    BOOTSTRAP_NAME: 'runtime-owner', BOOTSTRAP_PASSWORD: 'runtime-user-password-2026-long',
    SESSION_DAYS: '30', SHARE_DAYS: '30'
  };
  let service;
  let port;
  const stopService = async () => {
    if (!service || service.exitCode !== null) return;
    const ended = new Promise((resolve) => service.once('exit', resolve));
    service.kill('SIGTERM');
    await ended;
    service = null;
  };
  const startService = async () => {
    service = spawn(process.execPath, ['src/server.js'], { cwd: path.resolve(__dirname, '..'), env: childEnv, windowsHide: true });
    const failures = [];
    service.stderr.on('data', (chunk) => failures.push(String(chunk)));
    service.stdout.on('data', (chunk) => failures.push(String(chunk)));
    for (let attempt = 0; attempt < 80; attempt++) {
      if (service.exitCode !== null) throw new Error('生产 API 进程提前退出：' + failures.join('').slice(-2000));
      try {
        const response = await fetch('http://127.0.0.1:' + port + '/health', { signal: AbortSignal.timeout(500) });
        if (response.ok && (await response.json()).data.status === 'ok') return failures;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('生产 API 健康检查超时：' + failures.join('').slice(-2000));
  };
  try {
    const init = spawn(process.execPath, ['src/init-db.js'], { cwd: path.resolve(__dirname, '..'), env: childEnv, windowsHide: true });
    const initOutput = [];
    init.stdout.on('data', (chunk) => initOutput.push(String(chunk)));
    init.stderr.on('data', (chunk) => initOutput.push(String(chunk)));
    const initCode = await new Promise((resolve, reject) => {
      init.once('error', reject);
      init.once('exit', (code) => resolve(code));
    });
    assert.equal(initCode, 0, initOutput.join(''));
    assert.match(initOutput.join(''), /MySQL 5\.7\.44/);

    const portProbe = net.createServer();
    await new Promise((resolve) => portProbe.listen(0, '127.0.0.1', resolve));
    port = portProbe.address().port;
    await new Promise((resolve) => portProbe.close(resolve));
    childEnv.PORT = String(port);
    await startService();
    const adminLogin = await fetch('http://127.0.0.1:' + port + '/admin/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ name: 'admin', password: childEnv.ADMIN_PASSWORD })
    });
    assert.equal(adminLogin.status, 200);
    const userLogin = await fetch('http://127.0.0.1:' + port + '/typechoUsers/userLogin', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ params: JSON.stringify({ name: childEnv.BOOTSTRAP_NAME, password: childEnv.BOOTSTRAP_PASSWORD }) })
    });
    assert.equal(userLogin.status, 200);
    const userToken = (await userLogin.json()).data.token;
    const savedTimetable = await fetch('http://127.0.0.1:' + port + '/timetable/sync', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', token: userToken },
      body: new URLSearchParams({ params: JSON.stringify({ allTimetables: { 1: [[{ name: '进程重启保留课程', teacher: '验证教师' }]] } }) })
    });
    assert.equal(savedTimetable.status, 200);

    delete childEnv.ADMIN_PASSWORD;
    delete childEnv.BOOTSTRAP_NAME;
    delete childEnv.BOOTSTRAP_PASSWORD;
    await stopService();
    await startService();
    const persistedAdmin = await fetch('http://127.0.0.1:' + port + '/admin/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ name: 'admin', password: 'runtime-admin-password-2026-long' })
    });
    assert.equal(persistedAdmin.status, 200);
    const persistedUser = await fetch('http://127.0.0.1:' + port + '/typechoUsers/userLogin', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ params: JSON.stringify({ name: 'runtime-owner', password: 'runtime-user-password-2026-long' }) })
    });
    assert.equal(persistedUser.status, 200);
    const persistedToken = (await persistedUser.json()).data.token;
    const persistedTimetable = await fetch('http://127.0.0.1:' + port + '/timetable/get', { headers: { token: persistedToken } });
    assert.equal(persistedTimetable.status, 200);
    assert.match(persistedTimetable.body ? JSON.stringify(await persistedTimetable.json()) : '', /进程重启保留课程/);
  } finally {
    await stopService();
    auxiliaryDatabases.splice(auxiliaryDatabases.indexOf(databaseName), 1);
    await adminConnection.query('DROP DATABASE IF EXISTS ' + databaseName);
  }
});
