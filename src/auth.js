'use strict';

const crypto = require('node:crypto');
const { tokenHash } = require('./db');
const { HttpError } = require('./http');
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT.keylen, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), hash.toString('base64url')].join('$');
}

function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [n, r, p] = parts.slice(1, 4).map(Number);
  const salt = Buffer.from(parts[4], 'base64url');
  const expected = Buffer.from(parts[5], 'base64url');
  if (n !== SCRYPT.N || r !== SCRYPT.r || p !== SCRYPT.p || salt.length !== 16 || expected.length !== SCRYPT.keylen) return false;
  const actual = crypto.scryptSync(password, salt, expected.length, { N: n, r, p, keylen: expected.length });
  return crypto.timingSafeEqual(actual, expected);
}

function newToken() { return crypto.randomBytes(32).toString('base64url'); }

async function issueSession(db, uid, sessionDays) {
  return db.transaction(async (tx) => {
    const user = await tx.get('SELECT id, disabled FROM users WHERE id = ? FOR UPDATE', [uid]);
    if (!user || user.disabled) throw new HttpError(403, '账号已停用');
    const now = Date.now();
    const token = newToken();
    await tx.run('INSERT INTO sessions(token_hash, uid, expires_at, created_at) VALUES(?, ?, ?, ?)',
      [tokenHash(token), uid, now + sessionDays * 86400000, now]);
    return token;
  });
}

async function requireUser(db, req) {
  const token = req.headers.token || (req.headers.authorization || '').replace(/^Bearer /i, '');
  if (typeof token !== 'string' || !token || token.length > 256) return null;
  return db.get('SELECT u.id AS uid, u.name, u.phone, u.disabled, s.token_hash, s.expires_at ' +
    'FROM sessions s JOIN users u ON u.id = s.uid WHERE s.token_hash = ? AND s.expires_at > ?', [tokenHash(token), Date.now()]);
}

module.exports = { hashPassword, verifyPassword, newToken, issueSession, requireUser };
