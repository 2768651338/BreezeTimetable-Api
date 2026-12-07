'use strict';

const mysql = require('mysql2/promise');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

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
    "ALTER TABLE email_codes ADD COLUMN purpose VARCHAR(8) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'bind' AFTER last_sent_at"]
];

async function upgradeSchema(db) {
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
      return await action(client(connection));
    } finally {
      try { if (acquired) await connection.execute('SELECT RELEASE_LOCK(?)', [name]); }
      finally { connection.release(); }
    }
  };
  db.transaction = async (action) => {
    const connection = await pool.getConnection();
    let transactionStarted = false;
    try {
      await connection.beginTransaction();
      transactionStarted = true;
      const result = await action(client(connection));
      await connection.commit();
      transactionStarted = false;
      return result;
    } catch (error) {
      if (transactionStarted) await connection.rollback();
      throw error;
    } finally { connection.release(); }
  };
  try {
    await db.get('SELECT 1 AS ready');
    const version = await db.get('SELECT VERSION() AS version, @@version_comment AS comment');
    if (!isSupportedMysqlVersion(version)) {
      throw new Error('数据库必须是 Oracle MySQL 5.7.44，当前为 ' + (version?.version || 'unknown') + ' (' + (version?.comment || 'unknown') + ')');
    }
    if (options.initialize) await importSchema(env);
    await upgradeSchema(db);
    if (options.bootstrap !== false) {
      await db.withLock('bootstrap-admin', async (tx) => {
        if (await tx.get('SELECT id FROM admins LIMIT 1')) return;
        const adminPassword = typeof env.ADMIN_PASSWORD === 'string' && env.ADMIN_PASSWORD ? env.ADMIN_PASSWORD : '123456';
        if (adminPassword.length > 1024) throw new Error('ADMIN_PASSWORD 长度无效');
        const { hashPassword } = require('./auth');
        await tx.run('INSERT INTO admins(name, password_hash, created_at) VALUES(?, ?, ?)',
          ['admin', hashPassword(adminPassword), Date.now()]);
      });
    }
    return db;
  } catch (error) { await pool.end(); throw error; }
}

const tokenHash = (token) => crypto.createHash('sha256').update(token).digest('hex');
module.exports = { createDatabase, databaseOptions, connectionOptions, importSchema, upgradeSchema, tokenHash, isSupportedMysqlVersion };
