'use strict';

const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const mysql = require('mysql2/promise');
const { databaseOptions, isSupportedMysqlVersion } = require('./db');

const TABLES = [
  { name: 'users', columns: ['id', 'name', 'password_hash', 'phone', 'disabled', 'created_at'], key: ['id'] },
  { name: 'sessions', columns: ['token_hash', 'uid', 'expires_at', 'created_at'], key: ['token_hash'] },
  { name: 'sms_codes', columns: ['phone', 'code_hash', 'expires_at', 'attempts', 'last_sent_at'], key: ['phone'] },
  { name: 'timetables', columns: ['uid', 'payload', 'updated_at'], key: ['uid'] },
  { name: 'shares', columns: ['code', 'uid', 'payload', 'expires_at', 'created_at'], key: ['code'] },
  { name: 'push_bindings', columns: ['uid', 'client_id', 'app_type', 'updated_at'], key: ['uid', 'app_type'] },
  { name: 'admins', columns: ['id', 'name', 'password_hash', 'created_at'], key: ['id'] },
  { name: 'admin_sessions', columns: ['token_hash', 'admin_id', 'expires_at', 'created_at'], key: ['token_hash'] },
  { name: 'app_settings', columns: ['key', 'value', 'updated_at'], key: ['key'], targetName: 'app_settings' }
];

function sourcePath(args) {
  const index = args.indexOf('--source');
  if (index < 0 || !args[index + 1] || args[index + 1].startsWith('--')) {
    throw new Error('用法：npm run db:migrate:sqlite -- --source <SQLite 数据库绝对路径> --confirm-empty-target');
  }
  if (!args.includes('--confirm-empty-target')) throw new Error('必须显式确认目标 MySQL 数据库为空：添加 --confirm-empty-target');
  const file = path.resolve(args[index + 1]);
  if (!fs.statSync(file).isFile()) throw new Error('SQLite 来源必须是现有数据库文件');
  return file;
}

function validateSource(sqlite) {
  const integrity = sqlite.prepare('PRAGMA integrity_check').get();
  if (!integrity || integrity.integrity_check !== 'ok') throw new Error('SQLite 完整性检查失败');
  if (sqlite.prepare('PRAGMA foreign_key_check').all().length) throw new Error('SQLite 外键检查失败');
  const names = new Set(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
  const expected = new Set(TABLES.map((table) => table.name));
  for (const name of names) {
    if (!expected.has(name) && name !== 'sqlite_sequence') throw new Error('SQLite 包含未支持的数据表：' + name);
  }
  for (const table of TABLES) {
    if (!names.has(table.name)) throw new Error('SQLite 缺少数据表：' + table.name);
    const actual = new Set(sqlite.prepare('PRAGMA table_info(' + table.name + ')').all().map((row) => row.name));
    for (const column of table.columns) {
      if (!actual.has(column)) throw new Error('SQLite 数据表结构不兼容：' + table.name + '.' + column);
    }
  }
}

function sqliteValue(value) {
  if (typeof value === 'bigint') {
    const number = Number(value);
    if (!Number.isSafeInteger(number)) throw new Error('SQLite 整数超出 JavaScript 安全范围');
    return number;
  }
  return value;
}

function identifier(value) { const quote = String.fromCharCode(96); return quote + value.replaceAll(quote, quote + quote) + quote; }

async function migrate(file, env = process.env) {
  const sqlite = new DatabaseSync(file, { readOnly: true });
  let mysqlConnection;
  let mysqlTransaction = false;
  let sqliteTransaction = false;
  let lockAcquired = false;
  const counts = {};
  try {
    sqlite.exec('PRAGMA query_only = ON');
    sqlite.exec('BEGIN');
    sqliteTransaction = true;
    validateSource(sqlite);
    for (const table of TABLES) {
      const count = sqlite.prepare('SELECT COUNT(*) AS count FROM ' + table.name).get().count;
      counts[table.name] = Number(count);
    }

    mysqlConnection = await mysql.createConnection(databaseOptions(env));
    const [versionRows] = await mysqlConnection.execute('SELECT VERSION() AS version, @@version_comment AS comment');
    const version = versionRows[0];
    if (!isSupportedMysqlVersion(version)) {
      throw new Error('目标数据库必须是 Oracle MySQL 5.7.44，当前为 ' + (version?.version || 'unknown') + ' (' + (version?.comment || 'unknown') + ')');
    }
    const lockName = 'breeze:migrate:' + crypto.createHash('sha256').update(env.DB_NAME).digest('hex').slice(0, 40);
    const [lockRows] = await mysqlConnection.execute('SELECT GET_LOCK(?, 10) AS acquired', [lockName]);
    lockAcquired = lockRows[0].acquired === 1;
    if (!lockAcquired) throw new Error('迁移锁超时');
    const [tableRows] = await mysqlConnection.execute(
      'SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = \'BASE TABLE\''
    );
    // 迁移目标库只允许出现 migrate 会写入的表，外加仅供服务端使用的附属表。
    // 附属表清单必须与 sql/init.sql 保持一致：init.sql 新增表却漏更新这里，
    // 新建的目标库会多出一张非迁移表，迁移被自己的 schema 挡在门外。
    const expectedTables = new Set([
      ...TABLES.map((table) => table.targetName || table.name),
      'external_identities', 'campus_auth_requests', 'edu_ai_log', 'edu_ai_jobs', 'user_emails', 'email_codes', 'timetable_history'
    ]);
    const dataTables = tableRows.filter((row) => !['schema_versions', 'code_send_reservations'].includes(row.table_name));
    if (dataTables.length !== expectedTables.size || dataTables.some((row) => !expectedTables.has(row.table_name))) {
      throw new Error('MySQL 目标数据库包含非迁移目标表；拒绝写入');
    }
    for (const targetName of expectedTables) {
      const [targetCount] = await mysqlConnection.execute('SELECT COUNT(*) AS count FROM ' + identifier(targetName));
      if (Number(targetCount[0].count) !== 0) throw new Error('MySQL 目标表必须为空：' + targetName);
    }
    await mysqlConnection.beginTransaction();
    mysqlTransaction = true;
    for (const table of TABLES) {
      const targetName = table.targetName || table.name;
      const targetColumn = (column) => column === 'key' ? 'setting_key' : column;
      const sourceColumns = table.columns.map(identifier).join(', ');
      const targetColumns = table.columns.map((column) => identifier(targetColumn(column))).join(', ');
      const placeholders = table.columns.map(() => '?').join(', ');
      const select = sqlite.prepare('SELECT ' + sourceColumns + ' FROM ' + identifier(table.name));
      const verifyColumns = table.columns.map(targetColumn);
      const where = table.key.map((column) => identifier(targetColumn(column)) + ' = ?').join(' AND ');
      const readBack = 'SELECT ' + verifyColumns.map(identifier).join(', ') + ' FROM ' + identifier(targetName) + ' WHERE ' + where;
      for (const source of select.iterate()) {
        const values = table.columns.map((column) => sqliteValue(source[column]));
        await mysqlConnection.execute('INSERT INTO ' + identifier(targetName) + ' (' + targetColumns + ') VALUES (' + placeholders + ')', values);
        const keyValues = table.key.map((column) => sqliteValue(source[column]));
        const [rows] = await mysqlConnection.execute(readBack, keyValues);
        if (rows.length !== 1 || verifyColumns.some((column, index) => rows[0][column] !== values[index])) {
          throw new Error('MySQL 写入核对失败：' + table.name);
        }
      }
      const [rows] = await mysqlConnection.execute('SELECT COUNT(*) AS count FROM ' + identifier(targetName));
      if (Number(rows[0].count) !== counts[table.name]) throw new Error('迁移行数核对失败：' + table.name);
    }
    await mysqlConnection.commit();
    mysqlTransaction = false;
    return counts;
  } finally {
    try {
      if (mysqlConnection) {
        try { if (mysqlTransaction) await mysqlConnection.rollback(); }
        finally {
          try {
            if (lockAcquired) await mysqlConnection.execute('SELECT RELEASE_LOCK(?)', [
              'breeze:migrate:' + crypto.createHash('sha256').update(env.DB_NAME).digest('hex').slice(0, 40)
            ]);
          } finally { await mysqlConnection.end(); }
        }
      }
    } finally {
      try { if (sqliteTransaction) sqlite.exec('ROLLBACK'); }
      finally { sqlite.close(); }
    }
  }
}

async function main() {
  const file = sourcePath(process.argv.slice(2));
  const counts = await migrate(file);
  console.log('SQLite 只读迁移完成，MySQL 目标数据已逐行核对：');
  for (const [table, count] of Object.entries(counts)) console.log(table + ': ' + count);
  console.log('SQLite 源文件未修改：' + file);
}

if (require.main === module) {
  main().catch((error) => { console.error('SQLite 迁移失败：' + error.message); process.exitCode = 1; });
}

module.exports = { migrate, sourcePath, TABLES };
