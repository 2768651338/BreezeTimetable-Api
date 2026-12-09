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

async function call(route, { method = 'GET', token, fields, query, raw, headers = {}, origin = base } = {}) {
  const suffix = query ? `?${new URLSearchParams(query)}` : '';
  const body = raw === undefined && fields ? new URLSearchParams(fields).toString() : raw;
  const response = await fetch(`${origin}${route}${suffix}`, { method, body,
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

test('timetable AI parsing stays unconfigured, rejects bad input and never leaks credentials', async () => {
  const fresh = await login('owner', 'correct-horse-battery');
  // 真实教务页面内容必然含换行与制表符；旧实现在此返回 400「长度或格式无效」，属功能回归。
  const multiline = '周次   星期一   星期二\n\n第一大节(1-2)\n\t软件质量保证与测试 \n  老师:周加全讲师;时间:1-10周[1-3节];地点:科教楼';
  const aiOk = await call('/gpt/aiSuggest', { method: 'POST', token: fresh.token, fields: { token: fresh.token, scene: 'timetable', context: multiline } });
  assert.equal(aiOk.status, 503, '多行内容必须通过控制符校验，只因未配置 AI 返回 503');

  // 安全边界不能因放行多行而削弱
  assert.equal((await call('/gpt/aiSuggest', { method: 'POST', token: fresh.token, fields: { token: fresh.token, scene: 'timetable', context: 'abc\u0000def' } })).status, 400);
  assert.equal((await call('/gpt/aiSuggest', { method: 'POST', token: fresh.token, fields: { token: fresh.token, scene: 'timetable', context: 'abc\u001b[31mdef' } })).status, 400);
  assert.equal((await call('/gpt/aiSuggest', { method: 'POST', token: fresh.token, fields: { token: fresh.token, scene: 'timetable', context: 'x'.repeat(201 * 1024) } })).status, 400);
  assert.equal((await call('/gpt/aiSuggest', { method: 'POST', fields: { scene: 'timetable', context: multiline } })).status, 401);

  // 新接口在未配置时同样明确 503，绝不假装成功
  assert.equal((await call('/timetable/parseEduAi', { method: 'POST', token: fresh.token, fields: { token: fresh.token, content: multiline } })).status, 503);
  assert.equal((await call('/timetable/parseEduAi', { method: 'POST', fields: { content: multiline } })).status, 401);

  const info = await call('/timetable/eduAiInfo', { token: fresh.token });
  assert.equal(info.status, 200);
  assert.equal(info.body.data.enabled, false);
  assert.ok(Number.isInteger(info.body.data.maxInputBytes) && info.body.data.maxInputBytes >= 32 * 1024);
  assert.ok(Number.isInteger(info.body.data.maxParts) && info.body.data.maxParts >= 1);
  assert.equal((await call('/timetable/eduAiInfo')).status, 401);
  // 能力探测接口不得暴露 provider 与密钥
  const infoText = JSON.stringify(info.body);
  assert.ok(!/apiKey|apikey|sk-|Bearer|model|baseUrl/i.test(infoText));
});

test('adapted schools parse deterministically on the server and reject non-timetable pages', async () => {
  const fresh = await login('owner', 'correct-horse-battery');
  // 强智结构：表头含星期列，单元格带 qz-hasCourse-title 与「老师:…;时间:…;地点:…」详情
  const qz = '<table class="qz-weeklyTable"><thead><tr>' +
    '<th>周次</th><th>星期一</th><th>星期二</th><th>星期三</th><th>星期四</th><th>星期五</th><th>星期六</th><th>星期日</th>' +
    '</tr></thead><tbody><tr>' +
    '<td>第一大节(1-2)</td>' +
    '<td rowspan="2" class="qz-hasCourse"><ul class="courselists">' +
    '<li><div class="qz-hasCourse-title">课程甲</div><p><span class="qz-hasCourse-detailitem">老师:教师甲;时间:1-10周[1-3节];地点:教学楼A101</span></p></li>' +
    '<li><div class="qz-hasCourse-title">课程乙</div><p><span class="qz-hasCourse-detailitem">老师:教师乙;时间:1-9周(单)[1-2节];地点:教学楼B202</span></p></li>' +
    '</ul></td>' +
    '<td class="qz-hasCourse"><div class="qz-hasCourse-title">课程丙</div>' +
    '<p><span class="qz-hasCourse-detailitem">老师:教师丙;时间:12-16周[3-4节];地点:教学楼C303</span></p></td>' +
    '<td></td><td></td><td></td><td></td><td></td></tr></tbody></table>';
  const parsed = await call('/timetable/parseEdu', { method: 'POST', token: fresh.token, fields: { token: fresh.token, schoolId: 'gxstnu', html: qz } });
  assert.equal(parsed.status, 200, 'gxstnu 方式一必须能解析，旧实现直接 400 该学校请在客户端内直接解析');
  assert.equal(parsed.body.data.system, 'qz');
  const courses = parsed.body.data.courses;
  assert.equal(courses.length, 3);
  const byName = Object.fromEntries(courses.map((c) => [c.courseName, c]));
  assert.equal(byName['课程甲'].dayIndex, 0);
  assert.deepEqual(byName['课程甲'].sections, { start: 1, end: 3 });
  assert.deepEqual(byName['课程甲'].weeks, [{ start: 1, end: 10 }]);
  assert.equal(Object.hasOwn(byName['课程甲'], 'startSection'), false, '输出的必须是客户端协议结构而非扁平字段');
  // 单双周必须展开成显式周次，不能退化成全部周次
  assert.deepEqual(byName['课程乙'].weeks, [
    { start: 1, end: 1 }, { start: 3, end: 3 }, { start: 5, end: 5 },
    { start: 7, end: 7 }, { start: 9, end: 9 }
  ]);
  assert.equal(byName['课程丙'].dayIndex, 1);
  assert.deepEqual(byName['课程丙'].sections, { start: 3, end: 4 });
  for (const course of courses) {
    assert.ok(course.courseName && course.weeks.length > 0);
    assert.ok(course.dayIndex >= 0 && course.dayIndex <= 6);
    assert.ok(course.sections.start >= 1 && course.sections.end >= course.sections.start);
    assert.ok(course.weeks.every((range) => range.start >= 1 && range.end >= range.start && range.end <= 52));
  }

  // 非课表页面必须明确失败，不能产出空成功或编造课程
  const notTimetable = await call('/timetable/parseEdu', { method: 'POST', token: fresh.token, fields: { token: fresh.token, schoolId: 'gxstnu', html: '<html><body>请先登录</body></html>' } });
  assert.equal(notTimetable.status, 422);
  assert.match(notTimetable.body.msg, /未识别到|二维表/);
  // 空课表也不能伪装成成功
  const emptyTable = qz.replace(/qz-hasCourse/g, 'qz-default');
  assert.equal((await call('/timetable/parseEdu', { method: 'POST', token: fresh.token, fields: { token: fresh.token, schoolId: 'gxstnu', html: emptyTable } })).status, 422);
});

test('AI credentials are masked in admin responses and excluded from the public config', async () => {
  const adminLogin = await call('/admin/api/login', { method: 'POST', fields: { name: 'admin', password: process.env.TEST_ADMIN_PASSWORD || 'migration-test-admin-password-2026' } });
  const adminToken = adminLogin.body.data.token;
  const headers = { 'X-Admin-Token': adminToken };
  const secretValue = 'sk-integration-must-never-leak-9876';
  await db.run("INSERT INTO app_settings(setting_key, value, updated_at) VALUES('ai.apiKey', ?, ?), ('ai.model', ?, ?), ('ai.baseUrl', ?, ?)",
    [secretValue, Date.now(), 'integration-model', Date.now(), 'https://example.invalid/v1', Date.now()]);
  try {
    // 公开接口绝不能带出任何 ai.* 键
    const publicConfig = await call('/system/app', { query: { key: 'ebBPeQnm' } });
    assert.equal(publicConfig.status, 200);
    assert.ok(!JSON.stringify(publicConfig.body).includes(secretValue));
    assert.ok(!/"ai\./.test(JSON.stringify(publicConfig.body)));

    // 管理后台只回状态与掩码，密钥明文不可回读
    const config = await call('/admin/api/config', { headers });
    assert.equal(config.status, 200);
    assert.ok(!JSON.stringify(config.body).includes(secretValue));
    assert.equal(config.body.data.aiApiKeySet, true);
    assert.match(config.body.data.aiApiKeyMasked, /\*/);
    assert.equal(Object.hasOwn(config.body.data, 'ai.apiKey'), false);

    const integrations = await call('/admin/api/integrations', { headers });
    assert.equal(integrations.status, 200);
    assert.ok(!JSON.stringify(integrations.body).includes(secretValue));
    assert.equal(integrations.body.data.ai.apiKeySet, true);
    assert.match(integrations.body.data.ai.apiKeyMasked, /\*/);
    assert.equal(integrations.body.data.ai.source, 'database', '库内配置必须优先于环境变量');
    assert.ok(integrations.body.data.usage && typeof integrations.body.data.usage.total === 'number');

    // 保存时空密钥表示保持原值，显式清除才删除
    const sv = await call('/admin/api/integrations', { method: 'POST', headers, fields: {
      baseUrl: 'https://example.invalid/v1', model: 'integration-model', apiKey: '', timeoutMs: '60000',
      maxInputBytes: '262144', enabled: '1', csrf: adminToken
    } });
    assert.equal(sv.body.code, 1);
    assert.equal((await call('/admin/api/integrations', { headers })).body.data.ai.apiKeySet, true, '留空不应清除密钥');

    // 后台下调上限后必须真正拦住请求，否则 eduAiInfo 的返回值只是展示值而非约束。
    const lowered = await call('/admin/api/integrations', { method: 'POST', headers, fields: {
      baseUrl: 'https://example.invalid/v1', model: 'integration-model', apiKey: '', timeoutMs: '60000',
      maxInputBytes: String(32 * 1024), enabled: '1', csrf: adminToken
    } });
    assert.equal(lowered.body.code, 1);
    const owner = await login('owner', 'correct-horse-battery');
    const oversized = 'x'.repeat(40 * 1024);
    const blocked = await call('/timetable/parseEduAi', { method: 'POST', token: owner.token, fields: { content: oversized } });
    assert.equal(blocked.status, 413, '超过后台设定上限必须拒绝，不能只依赖 1 MiB 硬上限');
    assert.match(blocked.body.msg, /32 KiB/);
    assert.equal((await call('/timetable/eduAiInfo', { token: owner.token })).body.data.maxInputBytes, 32 * 1024);

    const emptyContent = JSON.stringify({ candidates: [] });
    const submit = await call('/timetable/parseEduAi', { method: 'POST', token: owner.token,
      fields: { content: emptyContent, async: '1' } });
    assert.equal(submit.status, 200);
    assert.equal(submit.body.data.status, 'processing');
    const { jobId } = submit.body.data;
    assert.ok(jobId);
    const query = { jobId };
    assert.equal((await call('/timetable/eduAiResult', { query })).status, 401);
    const other = await call('/timetable/eduAiResult', { token: tokens.other, query });
    const missing = await call('/timetable/eduAiResult', { token: owner.token, query: { jobId: crypto.randomUUID() } });
    assert.equal(other.status, 404);
    assert.deepEqual(other, missing);
    const deadline = Date.now() + 5000;
    let result;
    do {
      result = await call('/timetable/eduAiResult', { token: owner.token, query });
      if (result.status !== 200) break;
      assert.equal(result.body.data.status, 'processing');
      await new Promise((resolve) => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    const legacy = await call('/timetable/parseEduAi', { method: 'POST', token: owner.token,
      fields: { content: emptyContent } });
    assert.equal(result.status, 400);
    assert.match(result.body.msg, /课表候选内容为空/);
    assert.deepEqual(result, legacy);
  } finally {
    await db.run("DELETE FROM app_settings WHERE setting_key LIKE 'ai.%'");
  }
});

/**
 * 回归：后台五个非 AI 分段保存后必须回 JSON。
 *
 * 曾经五个分支都是「存完就 return true」，App 层看到 true 直接 return，
 * 只能发出 200 + 空 body；前端 response.json() 解析空串抛
 * Unexpected end of JSON input，用户看到的就是这句报错。
 * 这里逐个分段断言响应能被解析且 code === 1，避免再退化成裸 200。
 */
test('every non-AI settings section answers with parseable JSON', async () => {
  const adminLogin = await call('/admin/api/login', { method: 'POST', fields: { name: 'admin', password: process.env.TEST_ADMIN_PASSWORD || 'migration-test-admin-password-2026' } });
  const adminToken = adminLogin.body.data.token;
  const headers = { 'X-Admin-Token': adminToken };
  const save = async (fields) => call('/admin/api/integrations', { method: 'POST', headers, fields: { ...fields, csrf: adminToken } });
  const saved = await Promise.all([
    // 与后台页面一致：uniCloud 只提交模板 ID，不提交模板内容、AppID、AppKey 或签名。
    save({ section: 'sms', provider: 'unicloud', baseUrl: 'https://example.invalid/yunshu-sms',
      appSecret: 'regression-secret', templateId: '38827', codeLength: '6', ttlMs: '300000',
      resendSeconds: '60', timeoutMs: '15000', enabled: '1' }),
    save({ section: 'uniVerify', protocol: 'unicloud', verifyUrl: 'https://example.invalid/univerify-login',
      appSecret: 'regression-secret', appId: '', appKey: '', enabled: '1' }),
    save({ section: 'campus', enabled: '1' }),
    save({ section: 'push', appId: 'push-app', appKey: 'push-key', masterSecret: 'regression-secret', enabled: '1' }),
    save({ section: 'mail', provider: 'smtp', host: 'smtp.example.invalid', port: '465', username: 'robot@example.invalid',
      password: 'regression-secret', from: 'robot@example.invalid', fromName: '回归测试', baseUrl: 'https://example.invalid/',
      codeLength: '6', ttlMs: '600000', resendSeconds: '60', timeoutMs: '15000', secure: '1', enabled: '1' })
  ]);
  // call() 内部就是 response.json()，空 body 会在这里抛错而不是走到断言。
  for (const [index, response] of saved.entries()) {
    assert.equal(response.status, 200, `第 ${index + 1} 个分段应返回 200，实际 ${response.status}：${response.body.msg || ''}`);
    assert.equal(response.body.code, 1, `第 ${index + 1} 个分段应返回业务成功：${response.body.msg || ''}`);
    assert.equal(response.body.data.saved, true, `第 ${index + 1} 个分段应确认已保存`);
  }
  assert.deepEqual(saved.map((item) => item.body.data.section), ['sms', 'uniVerify', 'campus', 'push', 'mail']);

  // 落库后再读回，确认写入真的发生而不是只回了个成功。
  const readBack = await call('/admin/api/integrations', { headers });
  assert.equal(readBack.status, 200);
  assert.equal(readBack.body.data.sms.provider, 'unicloud');
  assert.equal(readBack.body.data.sms.templateId, '38827');
  assert.equal(readBack.body.data.sms.templateParam, '');
  assert.equal(readBack.body.data.sms.configured, true);
  assert.equal(readBack.body.data.uniVerify.protocol, 'unicloud');
  assert.equal(readBack.body.data.mail.host, 'smtp.example.invalid');
  assert.equal(readBack.body.data.push.appId, 'push-app');

  await db.run("DELETE FROM app_settings WHERE setting_key LIKE 'sms.%' OR setting_key LIKE 'univerify.%' " +
    "OR setting_key LIKE 'campus.%' OR setting_key LIKE 'push.%' OR setting_key LIKE 'mail.%'");
});

test('campus settings ignore retired addresses and the switch applies to authorization', async (t) => {
  const admin = await call('/admin/api/login', { method: 'POST', fields: { name: 'admin', password: testEnv.ADMIN_PASSWORD } });
  assert.equal(admin.status, 200);
  const csrf = admin.body.data.token;
  const headers = { 'X-Admin-Token': csrf };
  const { token } = await login('owner', 'correct-horse-battery');
  const retiredKey = 'campus.baseUrl';
  const retiredAddress = 'https://legacy-campus.invalid/';
  const readCampus = async (origin) => {
    const result = await call('/admin/api/integrations', { origin, headers });
    assert.equal(result.status, 200);
    return result.body.data.campus;
  };
  const readPublic = async (origin) => {
    const result = await call('/system/app', { origin, query: { key: 'ebBPeQnm' } });
    assert.equal(result.status, 200);
    assert.equal(Object.hasOwn(result.body.data, retiredKey), false);
    return result.body.data.integrations.campus;
  };
  const save = (fields) => call('/admin/api/integrations', { method: 'POST', headers, fields: { section: 'campus', csrf, ...fields } });
  async function startWith(address) {
    const instance = await createApp({ env: { ...testEnv, BOOTSTRAP_NAME: '', BOOTSTRAP_PASSWORD: '', CAMPUS_API_BASE_URL: address } });
    t.after(() => instance.shutdown());
    await new Promise((resolve) => instance.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${instance.address().port}`;
  }

  try {
    // 恢复升级前的真实数据库形态；保留域名只做本地校验，不访问外部授权服务。
    await db.run('INSERT INTO app_settings(setting_key, value, updated_at) VALUES (?, ?, ?)', [retiredKey, retiredAddress, Date.now()]);
    assert.deepEqual(await readCampus(base), { configured: false, source: 'none', enabled: true });
    assert.deepEqual(await readPublic(base), { enabled: false });
    assert.equal((await call('/appAuth/request', { method: 'POST', fields: {} })).status, 503);
    assert.equal((await save({ baseUrl: 'retired-field' })).status, 400);
    assert.equal((await save({ baseUrl: 'retired-field', enabled: '1' })).status, 200);
    assert.equal((await db.get('SELECT value FROM app_settings WHERE setting_key = ?', [retiredKey])).value, retiredAddress);

    const invalid = await startWith('http://campus-integration.invalid/');
    assert.deepEqual(await readCampus(invalid), { configured: false, source: 'none', enabled: true });
    assert.deepEqual(await readPublic(invalid), { enabled: false });
    assert.equal((await call('/account/campus', { origin: invalid, token })).status, 503);

    const valid = await startWith('https://campus-integration.invalid/api');
    assert.deepEqual(await readCampus(valid), { configured: true, source: 'environment', enabled: true });
    assert.deepEqual(await readPublic(valid), { enabled: true });
    assert.equal((await save({ enabled: '0' })).status, 200);
    assert.deepEqual(await readCampus(valid), { configured: false, source: 'environment', enabled: false });
    assert.deepEqual(await readPublic(valid), { enabled: false });
    for (const route of ['/appAuth/request', '/appAuth/token', '/account/campus/request', '/account/campus/bind']) {
      const blocked = await call(route, { origin: valid, method: 'POST', token, fields: {} });
      assert.equal(blocked.status, 503, route);
      assert.match(blocked.body.msg, /已停用/);
    }
    assert.equal((await call('/account/campus', { origin: valid, token })).status, 503);
    assert.equal((await save({ enabled: '1' })).status, 200);
    assert.deepEqual(await readPublic(valid), { enabled: true });
    const status = await call('/account/campus', { origin: valid, token });
    assert.equal(status.status, 200);
    assert.deepEqual(status.body.data, { bound: false });
  } finally {
    await db.run('DELETE FROM app_settings WHERE setting_key IN (?, ?)', [retiredKey, 'campus.enabled']);
  }
});

test('SMS settings only validate and update fields used by the selected provider', async () => {
  const adminLogin = await call('/admin/api/login', { method: 'POST', fields: { name: 'admin', password: testEnv.ADMIN_PASSWORD } });
  assert.equal(adminLogin.status, 200);
  const adminToken = adminLogin.body.data.token;
  const headers = { 'X-Admin-Token': adminToken };
  const readSms = async () => (await call('/admin/api/integrations', { headers })).body.data.sms;
  const save = async (fields) => call('/admin/api/integrations', {
    method: 'POST', headers, fields: { section: 'sms', csrf: adminToken, ...fields }
  });
  const { providerUrls } = await readSms();
  const template = '验证码 {code}，{minutes} 分钟内有效。';
  const secret = crypto.randomBytes(24).toString('hex');
  try {
    assert.equal((await save({ provider: 'luosimao', baseUrl: providerUrls.luosimao,
      appSecret: secret, templateParam: template })).status, 200);
    assert.equal((await save({ provider: 'aliyun', baseUrl: providerUrls.aliyun,
      appKey: crypto.randomBytes(12).toString('hex'), signName: '晚风课表', templateId: 'SMS_123456789' })).status, 200);
    const before = await readSms();

    // 忽略旧客户端仍提交的无关字段，也不能把它们写进数据库。
    const uniCloud = { provider: 'unicloud', baseUrl: providerUrls.unicloud, templateId: '38827' };
    const switched = await save({ ...uniCloud, appKey: '', signName: '', templateParam: '不适用的模板参数' });
    assert.deepEqual(switched, { status: 200, body: { code: 1, data: { section: 'sms', saved: true }, msg: 'success' } });
    const after = await readSms();
    assert.equal(after.provider, 'unicloud');
    assert.equal(after.templateId, '38827');
    assert.equal(after.appKey, before.appKey);
    assert.equal(after.signName, before.signName);
    assert.equal(after.templateParam, template);
    assert.equal(after.appSecretSet, true);
    assert.equal(after.appSecretMasked, before.appSecretMasked);
    assert.ok(!JSON.stringify(after).includes(secret));

    const invalidTemplate = await save({ provider: 'luosimao', baseUrl: providerUrls.luosimao,
      templateParam: '缺少验证码占位符' });
    assert.equal(invalidTemplate.status, 400);
    assert.equal(invalidTemplate.body.msg, '短信模板须包含 {code} 占位符');
    const insecureUrl = new URL(uniCloud.baseUrl);
    insecureUrl.protocol = 'http:';
    const invalidUrl = await save({ ...uniCloud, baseUrl: insecureUrl.href });
    assert.equal(invalidUrl.status, 400);
    assert.equal(invalidUrl.body.msg, '短信接口地址必须使用 HTTPS');
    assert.deepEqual(await readSms(), after, '拒绝请求后不应改写已存配置');

    // 生效字段显式提交空值仍能清除；取消清除或留空密钥保持原值。
    assert.equal((await save({ provider: 'luosimao', baseUrl: providerUrls.luosimao, templateParam: '' })).status, 200);
    assert.equal((await readSms()).templateParam, '');
    assert.equal((await readSms()).appSecretSet, true);
    assert.equal((await save({ ...uniCloud, clear_appSecret: '1' })).status, 200);
    const cleared = await readSms();
    assert.equal(cleared.appSecretSet, false);
    assert.equal(cleared.configured, false);
  } finally {
    await db.run("DELETE FROM app_settings WHERE setting_key LIKE 'sms.%'");
  }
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

test('admin manages About notices without exposing hidden text or internal settings', async () => {
  const admin = await call('/admin/api/login', { method: 'POST', fields: { name: 'admin', password: testEnv.ADMIN_PASSWORD } });
  assert.equal(admin.status, 200);
  const csrf = admin.body.data.token;
  const headers = { 'X-Admin-Token': csrf };
  const readPublic = async () => {
    const result = await call('/system/app', { query: { key: 'ebBPeQnm' } });
    assert.equal(result.status, 200);
    return result.body.data;
  };
  const save = (notices, requestHeaders = headers, csrfValue = csrf) => call('/admin/api/config', {
    method: 'POST', headers: requestHeaders, fields: {
      name: '晚风课表', description: '', website: '', logo: '', mail: '', version: '1.0.0', versionCode: '1001',
      versionIntro: '', androidUrl: '', ...notices, csrf: csrfValue
    }
  });
  const notices = {
    aboutRecordNumber: '备案流程验证 001', aboutRecordNumberShow: '1',
    aboutCopyright: '© 晚风课表 2026', aboutCopyrightShow: '1'
  };

  assert.equal((await readPublic()).aboutRecordNumber, undefined);
  const ordinaryUser = await login('owner', 'correct-horse-battery');
  const denied = await save(notices, { 'X-Admin-Token': ordinaryUser.token });
  assert.equal(denied.status, 401);
  assert.equal(denied.body.code, 401);
  const badCsrf = await save(notices, headers, 'wrong');
  assert.equal(badCsrf.status, 403);
  assert.equal(badCsrf.body.code, 403);
  assert.equal((await readPublic()).aboutRecordNumber, undefined);

  assert.equal((await save(notices)).body.code, 1);
  let publicConfig = await readPublic();
  for (const [key, value] of Object.entries(notices)) assert.equal(publicConfig[key], value);
  assert.equal((await save({})).body.code, 1);
  assert.equal((await readPublic()).aboutCopyright, notices.aboutCopyright);

  for (const invalid of [{ aboutRecordNumberShow: '2' }, { aboutRecordNumber: '备'.repeat(201) }]) {
    const result = await save({ ...notices, aboutCopyright: '不应写入', ...invalid });
    assert.equal(result.status, 400);
    assert.equal(result.body.code, 400);
  }
  assert.equal((await readPublic()).aboutCopyright, notices.aboutCopyright);

  assert.equal((await save({ ...notices, aboutRecordNumberShow: '0', aboutCopyright: '  ' })).body.code, 1);
  const adminConfig = (await call('/admin/api/config', { headers })).body.data;
  assert.equal(adminConfig.aboutRecordNumber, notices.aboutRecordNumber);
  assert.equal(adminConfig.aboutRecordNumberShow, '0');
  assert.equal(adminConfig.aboutCopyright, '');
  await db.run('INSERT INTO app_settings(setting_key, value, updated_at) VALUES(?, ?, ?)',
    ['internal.maintenanceNote', 'private', Date.now()]);
  try {
    publicConfig = await readPublic();
    assert.equal(publicConfig.aboutRecordNumber, undefined);
    assert.equal(publicConfig.aboutCopyright, undefined);
    assert.equal(publicConfig['internal.maintenanceNote'], undefined);
  } finally {
    await db.run('DELETE FROM app_settings WHERE setting_key = ?', ['internal.maintenanceNote']);
  }
});

test('dashboard data refresh requires a server-verified admin password and re-imports the schema', async () => {
  // 表数从 init.sql 推导，不再写死：写死会在 init.sql 增表后静默过期，
  // 让一条本该保护 schema 的断言变成假失败（8404e70 增两张邮件表后即如此）。
  // 必须锚定行首，init.sql 里有一行注释也提到了 CREATE TABLE，只按子串会多算一张。
  const schemaTables = (fs.readFileSync(path.join(__dirname, '..', 'sql', 'init.sql'), 'utf8')
    .match(/^CREATE TABLE IF NOT EXISTS/gm) || []).length;
  assert.ok(schemaTables > 0, 'init.sql 应至少包含一张表');
  assert.equal((await call('/admin/api/data/refresh', { method: 'POST', fields: { password: testEnv.ADMIN_PASSWORD } })).status, 401);
  const adminToken = (await call('/admin/api/login', { method: 'POST', fields: { name: 'admin', password: testEnv.ADMIN_PASSWORD } })).body.data.token;
  const headers = { 'X-Admin-Token': adminToken };
  const before = (await call('/admin/api/overview', { headers })).body.data;
  assert.equal((await call('/admin/api/data/refresh', { method: 'GET', headers })).status, 404);
  assert.equal((await call('/admin/api/data/refresh', { method: 'POST', headers, fields: { password: testEnv.ADMIN_PASSWORD } })).status, 403);
  assert.equal((await call('/admin/api/data/refresh', { method: 'POST', headers, fields: { password: 'wrong-password', csrf: adminToken } })).status, 403);
  assert.equal((await call('/admin/api/data/refresh', { method: 'POST', headers, fields: { password: '', csrf: adminToken } })).status, 403);
  assert.equal((await call('/admin/api/data/refresh', { method: 'POST', headers, fields: { password: 'a'.repeat(1025), csrf: adminToken } })).status, 403);
  const rejected = await call('/admin/api/data/refresh', { method: 'POST', headers, fields: { password: 'wrong-password', csrf: adminToken } });
  assert.equal(rejected.body.msg, '管理员密码错误，未执行数据表刷新');
  const afterReject = (await call('/admin/api/overview', { headers })).body.data;
  assert.deepEqual({ users: afterReject.users, backups: afterReject.backups, shares: afterReject.shares }, { users: before.users, backups: before.backups, shares: before.shares });
  const refreshed = await call('/admin/api/data/refresh', { method: 'POST', headers, fields: { password: testEnv.ADMIN_PASSWORD, csrf: adminToken } });
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.body.code, 1);
  assert.equal(refreshed.body.data.tables, schemaTables);
  assert.equal(typeof refreshed.body.data.elapsedMs, 'number');
  const afterRefresh = (await call('/admin/api/overview', { headers })).body.data;
  assert.deepEqual({ users: afterRefresh.users, backups: afterRefresh.backups, shares: afterRefresh.shares }, { users: before.users, backups: before.backups, shares: before.shares });
  assert.equal((await call('/admin/api/data/refresh', { method: 'POST', headers, fields: { password: testEnv.ADMIN_PASSWORD, csrf: adminToken } })).body.data.tables, schemaTables);
  assert.equal((await call('/admin/api/data/refresh', { method: 'POST', headers, fields: { password: testEnv.ADMIN_PASSWORD, csrf: 'wrong' } })).status, 403);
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
