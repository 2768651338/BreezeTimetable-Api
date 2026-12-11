'use strict';

// 邮箱验证码登录的离线协议测试：不联网、不连库。
// 真实发信与 MySQL 事务行为由 test/e2e.test.js 在 5.7.44 实例上跑。
//
// 注意 require 顺序：email-login 在加载时就解构了 mail.sendMail，所以必须先替换
// 导出再 require 它，否则桩函数不会被用上。
const test = require('node:test');
const assert = require('node:assert/strict');

const mail = require('../src/mail');
const sent = [];
mail.sendMail = async (settings, message) => { sent.push(message); return { queued: true }; };

const { loginWithEmailCode, requestLoginCode, resetRateLimits, emailAddress, codeValue } =
  require('../src/email-login');
const { tokenHash } = require('../src/db');

/**
 * 内存版 db。只实现 email-login 用到的几条语句，够验证分支即可：
 * 事务不做隔离（顺序执行），因为这里测的是判定逻辑不是并发语义。
 */
function fakeDb(settings = []) {
  const store = {
    email_codes: new Map(),
    reservations: new Map(),
    users: [],
    user_emails: [],
    app_settings: settings,
    nextUid: 1
  };
  const normalized = (sql) => sql.replace(/\s+/g, ' ').trim();

  const get = async (sql, args = []) => {
    const q = normalized(sql);
    if (q.includes("FROM app_settings WHERE setting_key LIKE")) {
      return store.app_settings[0] || null;
    }
    if (q.includes('SELECT * FROM email_codes')) return store.email_codes.get(args[0]) || null;
    if (q.includes('FROM code_send_reservations')) return store.reservations.get(args[0]) || null;
    if (q.startsWith('SELECT * FROM users WHERE id')) {
      return store.users.find((item) => item.id === args[0]) || null;
    }
    if (q.includes('SELECT last_sent_at FROM email_codes')) {
      const row = store.email_codes.get(args[0]);
      return row ? { last_sent_at: row.last_sent_at } : null;
    }
    if (q.includes('JOIN users u ON u.id = ue.uid')) {
      const bind = store.user_emails.find((item) => item.email === args[0]);
      if (!bind) return null;
      const user = store.users.find((item) => item.id === bind.uid);
      return { uid: bind.uid, disabled: user ? user.disabled : 1 };
    }
    if (q.includes('SELECT ue.uid FROM user_emails')) {
      const bind = store.user_emails.find((item) => item.email === args[0]);
      return bind ? { uid: bind.uid } : null;
    }
    return null;
  };

  const run = async (sql, args = []) => {
    const q = normalized(sql);
    if (q.startsWith('INSERT INTO code_send_reservations')) {
      const [key, id, expiresAt] = args;
      store.reservations.set(key, { id, expires_at: expiresAt });
      return { affectedRows: 1 };
    }
    if (q.startsWith('DELETE FROM code_send_reservations')) {
      const [key, id, now] = args;
      const reservation = store.reservations.get(key);
      const matches = reservation?.id === id && reservation.expires_at > now;
      return { affectedRows: matches && store.reservations.delete(key) ? 1 : 0 };
    }
    if (q.startsWith('INSERT INTO email_codes')) {
      const [email, codeHash, expiresAt, lastSentAt, purpose] = args;
      store.email_codes.set(email, {
        email, code_hash: codeHash, expires_at: expiresAt, attempts: 0, last_sent_at: lastSentAt, purpose
      });
      return { affectedRows: 1 };
    }
    if (q.startsWith('UPDATE email_codes SET attempts')) {
      const row = store.email_codes.get(args[0]);
      if (row) row.attempts += 1;
      return { affectedRows: row ? 1 : 0 };
    }
    if (q.startsWith('DELETE FROM email_codes')) {
      return { affectedRows: store.email_codes.delete(args[0]) ? 1 : 0 };
    }
    if (q.startsWith('INSERT INTO users')) {
      const id = store.nextUid++;
      store.users.push({ id, name: args[0], disabled: 0 });
      return { insertId: id };
    }
    if (q.startsWith('INSERT INTO user_emails')) {
      store.user_emails.push({ uid: args[0], email: args[1], verified: 1 });
      return { affectedRows: 1 };
    }
    throw new Error('fakeDb 未实现: ' + q);
  };

  return {
    store,
    all: async (sql) => {
      const q = normalized(sql);
      if (q.includes("setting_key LIKE 'mail.%'")) {
        return store.app_settings.filter((row) => row.setting_key.startsWith('mail.'));
      }
      return [];
    },
    get,
    run,
    transaction: async (action) => action({ get, run }),
    withLock: async (_label, action) => action({ transaction: async (callback) => callback({ get, run }) })
  };
}

const MAIL_ROWS = [
  { setting_key: 'mail.host', value: 'smtp.example.com' },
  { setting_key: 'mail.from', value: 'noreply@example.com' },
  { setting_key: 'mail.resendSeconds', value: '30' },
  { setting_key: 'mail.codeLength', value: '6' }
];

const req = (ip = '203.0.113.9') => ({ headers: {}, socket: { remoteAddress: ip } });

/** 写一条已验证的登录码，返回明文。 */
function seedCode(store, address, code, overrides = {}) {
  const now = Date.now();
  store.email_codes.set(address, {
    email: address,
    code_hash: tokenHash(code),
    expires_at: now + 300_000,
    attempts: 0,
    last_sent_at: now,
    purpose: 'login',
    ...overrides
  });
  return code;
}

test('验证码登录：没有验证码时拒绝', async () => {
  const db = fakeDb(MAIL_ROWS);
  await assert.rejects(
    () => loginWithEmailCode(db, {}, { email: 'a@example.com', code: '123456' }),
    (error) => error.status === 403 || error.statusCode === 403
  );
});

test('验证码登录：错误验证码累计一次失败', async () => {
  const db = fakeDb(MAIL_ROWS);
  seedCode(db.store, 'a@example.com', '123456');
  await assert.rejects(() => loginWithEmailCode(db, {}, { email: 'a@example.com', code: '000000' }));
  assert.equal(db.store.email_codes.get('a@example.com').attempts, 1);
  assert.equal(db.store.users.length, 0);
});

test('验证码登录：绑定用途的验证码不能用来登录', async () => {
  const db = fakeDb(MAIL_ROWS);
  seedCode(db.store, 'a@example.com', '123456', { purpose: 'bind' });
  await assert.rejects(() => loginWithEmailCode(db, {}, { email: 'a@example.com', code: '123456' }));
  assert.equal(db.store.users.length, 0);
  // 用途不符时不算「试错」，验证码保持原样，绑定流程仍可用它。
  assert.equal(db.store.email_codes.get('a@example.com').attempts, 0);
});

test('验证码登录：错误 5 次后即使输对也失效', async () => {
  const db = fakeDb(MAIL_ROWS);
  seedCode(db.store, 'a@example.com', '123456', { attempts: 5 });
  await assert.rejects(() => loginWithEmailCode(db, {}, { email: 'a@example.com', code: '123456' }));
  assert.equal(db.store.users.length, 0);
});

test('验证码登录：过期验证码拒绝', async () => {
  const db = fakeDb(MAIL_ROWS);
  seedCode(db.store, 'a@example.com', '123456', { expires_at: Date.now() - 1000 });
  await assert.rejects(() => loginWithEmailCode(db, {}, { email: 'a@example.com', code: '123456' }));
  assert.equal(db.store.users.length, 0);
});

test('验证码登录：邮箱没有主人时自动建号并绑定', async () => {
  const db = fakeDb(MAIL_ROWS);
  seedCode(db.store, 'new@example.com', '123456');
  const user = await loginWithEmailCode(db, {}, { email: 'new@example.com', code: '123456' });
  assert.equal(user.id, 1);
  assert.ok(user.name.startsWith('邮箱'));
  assert.deepEqual(db.store.user_emails.map((row) => [row.uid, row.email, row.verified]), [[1, 'new@example.com', 1]]);
  // 验证码是一次性的
  assert.equal(db.store.email_codes.has('new@example.com'), false);
});

test('验证码登录：邮箱已绑定时进入原账号，不新建号', async () => {
  const db = fakeDb(MAIL_ROWS);
  db.store.users.push({ id: 7, name: '老用户', disabled: 0 });
  db.store.user_emails.push({ uid: 7, email: 'old@example.com', verified: 1 });
  seedCode(db.store, 'old@example.com', '123456');
  const user = await loginWithEmailCode(db, {}, { email: 'old@example.com', code: '123456' });
  assert.equal(user.id, 7);
  assert.equal(user.name, '老用户');
  assert.equal(db.store.users.length, 1);
});

test('验证码登录：邮箱主人的账号已停用时拒绝', async () => {
  const db = fakeDb(MAIL_ROWS);
  db.store.users.push({ id: 8, name: '停用', disabled: 1 });
  db.store.user_emails.push({ uid: 8, email: 'off@example.com', verified: 1 });
  seedCode(db.store, 'off@example.com', '123456');
  await assert.rejects(
    () => loginWithEmailCode(db, {}, { email: 'off@example.com', code: '123456' }),
    (error) => (error.status === 403 || error.statusCode === 403) && /停用/.test(error.message)
  );
});

test('发送登录验证码：写入 login 用途、邮件文案说明可直接登录', async () => {
  resetRateLimits();
  sent.length = 0;
  const db = fakeDb(MAIL_ROWS);
  const result = await requestLoginCode(db, {}, { email: 'Coder@Example.com ' }, req());
  assert.deepEqual(result, { resendSeconds: 30, codeLength: 6 });
  const row = db.store.email_codes.get('coder@example.com');
  assert.equal(row.purpose, 'login');
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /登录或注册/);
  assert.doesNotMatch(sent[0].text, /绑定邮箱/);
  assert.equal(sent[0].to, 'coder@example.com');
});

test('发送登录验证码：未配置邮件服务时 503', async () => {
  resetRateLimits();
  const db = fakeDb([]);
  await assert.rejects(
    () => requestLoginCode(db, {}, { email: 'a@example.com' }, req()),
    (error) => (error.status === 503 || error.statusCode === 503) && /尚未配置/.test(error.message)
  );
});

test('发送登录验证码：同一邮箱重发间隔内拒绝', async () => {
  resetRateLimits();
  const db = fakeDb(MAIL_ROWS);
  await requestLoginCode(db, {}, { email: 'a@example.com' }, req('203.0.113.11'));
  await assert.rejects(
    () => requestLoginCode(db, {}, { email: 'a@example.com' }, req('203.0.113.12')),
    (error) => (error.status === 429 || error.statusCode === 429) && /频繁/.test(error.message)
  );
});

test('发送登录验证码：单 IP 每小时超过上限拒绝', async () => {
  resetRateLimits();
  const db = fakeDb(MAIL_ROWS);
  const ip = '203.0.113.20';
  // 换邮箱才能绕过「同一邮箱 60 秒重发间隔」，把 IP 维度的额度单独逼出来。
  for (let i = 0; i < 12; i += 1) {
    await requestLoginCode(db, {}, { email: `bulk${i}@example.com` }, req(ip));
  }
  await assert.rejects(
    () => requestLoginCode(db, {}, { email: 'bulk-extra@example.com' }, req(ip)),
    (error) => (error.status === 429 || error.statusCode === 429)
  );
  // 另一个 IP 不受影响
  await requestLoginCode(db, {}, { email: 'bulk-other@example.com' }, req('203.0.113.21'));
  resetRateLimits();
});

test('邮箱与验证码格式校验', () => {
  assert.equal(emailAddress('  Coder@Example.COM '), 'coder@example.com');
  assert.throws(() => emailAddress('not-an-email'), (error) => error.status === 400 || error.statusCode === 400);
  assert.equal(codeValue(' 123456 '), '123456');
  assert.throws(() => codeValue('12ab56'), (error) => error.status === 400 || error.statusCode === 400);
  assert.throws(() => codeValue('123'), (error) => error.status === 400 || error.statusCode === 400);
});

test('验证码邮件文案可自定义，默认保持绑定措辞', () => {
  const bound = mail.buildCodeMail('123456', 300_000);
  assert.match(bound.text, /绑定邮箱/);
  const login = mail.buildCodeMail('123456', 300_000, { title: '你正在登录，验证码为：', footer: '忽略即可。' });
  assert.match(login.text, /正在登录/);
  assert.match(login.text, /忽略即可。/);
  assert.match(login.text, /5 分钟内有效/);
});
