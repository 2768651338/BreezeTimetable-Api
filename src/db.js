'use strict';

const mysql = require('mysql2/promise');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { migrateSettingSecrets } = require('./setting-secrets');

function integer(value, fallback, min, max, name) {
  const result = value === undefined || value === '' ? fallback : Number(value);
  if (!Number.isSafeInteger(result) || result < min || result > max) throw new Error(name + ' 配置无效');
  return result;
}

function connectionOptions(env = process.env, includeDatabase = true) {
  if (includeDatabase && (!env.DB_NAME || !/^[A-Za-z0-9_]{1,64}$/.test(env.DB_NAME))) throw new Error('必须配置有效的 DB_NAME');
  if (!env.DB_USER) throw new Error('必须配置 DB_USER');
  if (env.NODE_ENV === 'production' && !env.DB_PASSWORD) throw new Error('生产环境必须配置 DB_PASSWORD');
  return {
    host: env.DB_HOST || '127.0.0.1', port: integer(env.DB_PORT, 3306, 1, 65535, 'DB_PORT'),
    user: env.DB_USER, password: env.DB_PASSWORD || '', ...(includeDatabase ? { database: env.DB_NAME } : {}),
    charset: 'utf8mb4', supportBigNumbers: true, bigNumberStrings: false,
    connectTimeout: 10000, multipleStatements: false,
    connectionLimit: integer(env.DB_POOL_SIZE, 10, 1, 100, 'DB_POOL_SIZE'),
    waitForConnections: true, queueLimit: 100, enableKeepAlive: true
  };
}

function databaseOptions(env = process.env) { return connectionOptions(env); }

/**
 * 重新导入 sql/init.sql。脚本只包含 CREATE TABLE IF NOT EXISTS，重复执行不会清除或改写现有数据。
 * init-db 初始化与后台「刷新数据」共用这一份实现。
 */
async function importSchema(env = process.env) {
  const connection = await mysql.createConnection({ ...connectionOptions(env), multipleStatements: true });
  try { await connection.query(fs.readFileSync(path.join(__dirname, '..', 'sql', 'init.sql'), 'utf8')); }
  finally { await connection.end(); }
}

/**
 * 存量库补列。
 *
 * sql/init.sql 全是 CREATE TABLE IF NOT EXISTS，已经存在的表不会被改写；而 Oracle
 * MySQL 5.7 没有 ADD COLUMN IF NOT EXISTS，所以只能先查 information_schema 再补。
 * 每条升级都必须幂等：列已存在就跳过，表不存在也跳过（交给 init.sql 建表时带上）。
 */
const COLUMN_UPGRADES = [
  ['email_codes', 'purpose',
    "ALTER TABLE email_codes ADD COLUMN purpose VARCHAR(8) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'bind' AFTER last_sent_at"],
  ['admins', 'must_change_password',
    'ALTER TABLE admins ADD COLUMN must_change_password TINYINT(1) NOT NULL DEFAULT 0'],
  ['admins', 'role',
    "ALTER TABLE admins ADD COLUMN role VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'owner'"]
];

async function upgradeSchema(db) {
  const reservations = await db.get('SELECT TABLE_NAME FROM information_schema.TABLES ' +
    "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'code_send_reservations'");
  if (!reservations) {
    await db.run('CREATE TABLE IF NOT EXISTS code_send_reservations (' +
      'recipient_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY, ' +
      'reservation_id CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, ' +
      'expires_at BIGINT UNSIGNED NOT NULL, KEY code_send_expiry (expires_at)) ENGINE=InnoDB');
  }
  const legacyPushKey = await db.get("SELECT COLUMN_NAME AS column_name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'push_bindings' AND INDEX_NAME = 'PRIMARY' AND SEQ_IN_INDEX = 1");
  if (legacyPushKey?.column_name === 'uid') {
    await db.run('ALTER TABLE push_bindings ADD COLUMN session_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL, ' +
      'ADD KEY push_user_app (uid, app_type), ADD UNIQUE KEY push_session_app (session_hash, app_type), ' +
      'DROP PRIMARY KEY, ADD PRIMARY KEY (client_id), DROP KEY push_client_unique, ' +
      'ADD CONSTRAINT push_session_fk FOREIGN KEY (session_hash) REFERENCES sessions(token_hash) ON DELETE CASCADE');
  }
  const shareCodeColumn = await db.get("SELECT CHARACTER_MAXIMUM_LENGTH AS max_length FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shares' AND COLUMN_NAME = 'code'");
  if (Number(shareCodeColumn?.max_length) === 6) {
    await db.run('ALTER TABLE shares MODIFY COLUMN code VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL');
  }
  for (const [table, index, columns] of [
    ['timetables', 'timetable_admin_order', 'updated_at, uid'],
    ['shares', 'shares_admin_order', 'created_at, code']
  ]) {
    const present = await db.get('SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1', [table, index]);
    if (!present) {
      try { await db.run(`ALTER TABLE ${table} ADD KEY ${index} (${columns})`); }
      catch (error) { if (error.code !== 'ER_DUP_KEYNAME') throw error; }
    }
  }
  for (const [table, column, sql] of COLUMN_UPGRADES) {
    const tableRow = await db.get('SELECT COUNT(*) AS present FROM information_schema.TABLES ' +
      'WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    if (!Number(tableRow?.present)) continue;
    const columnRow = await db.get('SELECT COUNT(*) AS present FROM information_schema.COLUMNS ' +
      'WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]);
    if (Number(columnRow?.present)) continue;
    await db.run(sql);
  }
}

const SCHEMA_VERSION = 2;

async function applySchemaVersion(db) {
  await db.run('CREATE TABLE IF NOT EXISTS schema_versions (version INT UNSIGNED PRIMARY KEY, applied_at BIGINT UNSIGNED NOT NULL) ENGINE=InnoDB');
  if (await db.get('SELECT version FROM schema_versions WHERE version = ?', [SCHEMA_VERSION])) return;
  await upgradeSchema(db);
  await db.run('INSERT INTO schema_versions (version, applied_at) VALUES (?, ?)', [SCHEMA_VERSION, Date.now()]);
}

async function requireSchemaVersion(db) {
  const message = `数据库尚未完成结构迁移 ${SCHEMA_VERSION}，请使用维护账号运行 npm run db:init`;
  try {
    if (await db.get('SELECT version FROM schema_versions WHERE version = ?', [SCHEMA_VERSION])) return;
  } catch (error) {
    if (error.code !== 'ER_NO_SUCH_TABLE') throw error;
  }
  throw new Error(message);
}

function isSupportedMysqlVersion(info) {
  if (!info || typeof info.version !== 'string' || typeof info.comment !== 'string') return false;
  return /^5\.7\.44(?:$|[-+])/.test(info.version) &&
    /^(?:MySQL\b|Source distribution$)/i.test(info.comment) &&
    !/mariadb|percona/i.test(info.version + ' ' + info.comment);
}

function client(executor) {
  return {
    async all(sql, args = []) { const [rows] = await executor.execute(sql, args); return rows; },
    async get(sql, args = []) { const [rows] = await executor.execute(sql, args); return rows[0] || null; },
    async run(sql, args = []) { const [result] = await executor.execute(sql, args); return result; }
  };
}

async function transaction(connection, action) {
  await connection.beginTransaction();
  try {
    const result = await action(client(connection));
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  }
}

async function createDatabase(env = process.env, options = {}) {
  const config = databaseOptions(env);
  const pool = mysql.createPool(config);
  const db = { ...client(pool), close: () => pool.end() };
  db.withLock = async (label, action) => {
    const connection = await pool.getConnection();
    const name = 'breeze:' + crypto.createHash('sha256').update(config.database + ':' + label).digest('hex').slice(0, 50);
    let acquired = false;
    try {
      const [rows] = await connection.execute('SELECT GET_LOCK(?, 10) AS acquired', [name]);
      acquired = rows[0].acquired === 1;
      if (!acquired) throw new Error('数据库初始化锁超时');
      return await action({ ...client(connection), transaction: (callback) => transaction(connection, callback) });
    } finally {
      try { if (acquired) await connection.execute('SELECT RELEASE_LOCK(?)', [name]); }
      finally { connection.release(); }
    }
  };
  db.transaction = async (action) => {
    const connection = await pool.getConnection();
    try { return await transaction(connection, action); }
    finally { connection.release(); }
  };
  try {
    await db.get('SELECT 1 AS ready');
    const version = await db.get('SELECT VERSION() AS version, @@version_comment AS comment');
    if (!isSupportedMysqlVersion(version)) {
      throw new Error('数据库必须是 Oracle MySQL 5.7.44，当前为 ' + (version?.version || 'unknown') + ' (' + (version?.comment || 'unknown') + ')');
    }
    if (options.initialize) {
      await db.withLock('schema-upgrade', async (locked) => {
        await importSchema(env);
        await applySchemaVersion(locked);
      });
    } else if (env.DB_SCHEMA_MANAGED === '1') {
      await requireSchemaVersion(db);
    } else {
      await db.withLock('schema-upgrade', upgradeSchema);
    }
    if (options.bootstrap !== false) {
      await migrateSettingSecrets(db, env);
      const event = await db.withLock('bootstrap-admin', (locked) => locked.transaction(async (tx) => {
        const admins = await tx.all('SELECT id, name, password_hash FROM admins FOR UPDATE');
        const { hashPassword, verifyPassword } = require('./auth');
        const legacy = admins.find((admin) => admin.name === 'admin' && verifyPassword('123456', admin.password_hash));
        if (admins.length && !legacy) return;
        const password = env.ADMIN_PASSWORD;
        if (typeof password !== 'string' || password.trim().length < 16 || password.length > 1024) {
          throw new Error('首次创建管理员或迁移旧默认密码时，必须设置独立生成的 ADMIN_PASSWORD（16 至 1024 个字符）');
        }
        const passwordHash = hashPassword(password);
        if (legacy) {
          await tx.run('UPDATE admins SET password_hash = ?, must_change_password = 1 WHERE id = ?', [passwordHash, legacy.id]);
          await tx.run('DELETE FROM admin_sessions WHERE admin_id = ?', [legacy.id]);
          return '已更新旧管理员引导凭据并撤销旧会话';
        } else {
          await tx.run('INSERT INTO admins(name, password_hash, must_change_password, created_at) VALUES(?, ?, 1, ?)',
            ['admin', passwordHash, Date.now()]);
          return '已创建待完成首登改密的管理员';
        }
      }));
      if (event) console.log(event);
    }
    return db;
  } catch (error) { await pool.end(); throw error; }
}

const tokenHash = (token) => crypto.createHash('sha256').update(token).digest('hex');
async function reserveCodeSend(db, recipientKey, leaseMs, checkCooldown) {
  const recipientHash = tokenHash(recipientKey);
  const id = crypto.randomBytes(32).toString('hex');
  return db.withLock(`code-send:${recipientHash}`, (locked) => locked.transaction(async (tx) => {
    const now = Date.now();
    const existing = await tx.get('SELECT expires_at FROM code_send_reservations WHERE recipient_hash = ?', [recipientHash]);
    if (Number(existing?.expires_at) > now) return null;
    await checkCooldown(tx, now);
    await tx.run('INSERT INTO code_send_reservations (recipient_hash, reservation_id, expires_at) VALUES (?, ?, ?) ' +
      'ON DUPLICATE KEY UPDATE reservation_id = VALUES(reservation_id), expires_at = VALUES(expires_at)',
    [recipientHash, id, now + leaseMs]);
    return { recipientHash, id };
  }));
}

async function finishCodeSend(db, reservation, saveCode) {
  const { recipientHash, id } = reservation;
  return db.withLock(`code-send:${recipientHash}`, (locked) => locked.transaction(async (tx) => {
    const acquired = await tx.run('DELETE FROM code_send_reservations WHERE recipient_hash = ? AND reservation_id = ? AND expires_at > ?',
      [recipientHash, id, Date.now()]);
    if (!acquired.affectedRows) return false;
    await saveCode(tx, Date.now());
    return true;
  }));
}

async function releaseCodeSend(db, { recipientHash, id }) {
  await db.run('DELETE FROM code_send_reservations WHERE recipient_hash = ? AND reservation_id = ?', [recipientHash, id]);
}

module.exports = { createDatabase, databaseOptions, connectionOptions, importSchema, upgradeSchema, tokenHash, isSupportedMysqlVersion,
  reserveCodeSend, finishCodeSend, releaseCodeSend };
