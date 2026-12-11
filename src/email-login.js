'use strict';

/**
 * 邮箱验证码登录 / 注册。
 *
 * 与「账号设置里绑定邮箱」是两条独立链路：
 *  - 绑定：已登录用户把邮箱挂到当前账号（app.js 的 bindEmail）；
 *  - 登录：未登录用户凭邮箱验证码进入，邮箱没有主人就自动建号（本文件）。
 *
 * 两者共用 email_codes 表，但用途必须分开：登录码写 purpose='login'，绑定码写
 * purpose='bind'，各自只认自己的。否则拿到一个登录码就能把它当成绑定码，把别人的
 * 邮箱挂到自己账号上。
 *
 * 安全约束（与手机号登录对齐，并按邮箱的暴露面收紧）：
 *  - 发码不做「该邮箱是否已注册」的预检，避免把注册状态泄漏给任何人；
 *  - 同一邮箱 60 秒内只能发一次（库里），同一来源 IP 每小时最多 12 次（内存）；
 *  - 验证码只存 sha256，5 次错误即失效，验证成功立刻删除；
 *  - 首次登录建号走唯一键兜底（ER_DUP_ENTRY 回查），并发下不会建出两个账号。
 */

const crypto = require('node:crypto');
const { tokenHash, reserveCodeSend, finishCodeSend, releaseCodeSend } = require('./db');
const { HttpError } = require('./http');
const { mailAddress, sendMail, buildCodeMail, mailCode, resolveMailSettings } = require('./mail');

/** 验证码用途：登录码与绑定码互不通用。 */
const PURPOSES = ['login', 'bind'];
const CODE_ATTEMPTS = 5;
const IP_WINDOW_MS = 3600_000;
const IP_LIMIT = 12;

/**
 * 邮箱发码的内存节流。
 *
 * 只按来源 IP 计数、不落库：这是「防轰炸」的软护栏，多实例部署时各自算一份，
 * 仍能挡住单机上的脚本刷取；真正的强约束是同一邮箱的重发间隔（在库里）。
 */
const ipHits = new Map();

function clientIp(req) {
  const forwarded = req?.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded) return forwarded.split(',')[0].trim().slice(0, 64);
  return typeof req?.socket?.remoteAddress === 'string' ? req.socket.remoteAddress.slice(0, 64) : '';
}

function checkIpRate(ip, now = Date.now()) {
  if (!ip) return;
  const hits = (ipHits.get(ip) || []).filter((at) => now - at < IP_WINDOW_MS);
  if (hits.length >= IP_LIMIT) throw new HttpError(429, '发送过于频繁，请稍后再试');
  hits.push(now);
  ipHits.set(ip, hits);
  if (ipHits.size > 10_000) {
    for (const [key, value] of ipHits) {
      if (!value.some((at) => now - at < IP_WINDOW_MS)) ipHits.delete(key);
    }
  }
}

/** 只给测试与运维用：清空内存节流表，避免上一个用例的计数影响下一个。 */
function resetRateLimits() {
  ipHits.clear();
}

/** 邮箱格式沿用 mailAddress，错误文案面向用户统一成一句。 */
function emailAddress(value) {
  const address = mailAddress(value);
  if (!address) throw new HttpError(400, '邮箱格式无效');
  return address;
}

function codeValue(value) {
  if (typeof value !== 'string') throw new HttpError(400, '验证码格式无效');
  const code = value.trim();
  if (!/^\d{4,8}$/.test(code)) throw new HttpError(400, '验证码格式无效');
  return code;
}

async function checkEmailCode(tx, address, code, purpose) {
  const row = await tx.get('SELECT * FROM email_codes WHERE email = ? FOR UPDATE', [address]);
  if (!row || row.purpose !== purpose || Number(row.expires_at) <= Date.now() || Number(row.attempts) >= CODE_ATTEMPTS) {
    return false;
  }
  if (crypto.timingSafeEqual(Buffer.from(row.code_hash), Buffer.from(tokenHash(code)))) return true;
  await tx.run('UPDATE email_codes SET attempts = attempts + 1 WHERE email = ?', [address]);
  // 调用方必须在事务提交之后返回校验错误，否则失败次数也会回滚。
  return false;
}

/**
 * 发送邮箱登录验证码，返回 resendSeconds / codeLength 供客户端倒计时与限长。
 * 不回显邮箱是否已注册。
 */
async function requestLoginCode(db, env, form, req) {
  const settings = await resolveMailSettings(env, db);
  if (!settings.configured) throw new HttpError(503, '邮箱服务尚未配置，请联系管理员');
  const address = emailAddress(form.email);
  checkIpRate(clientIp(req));
  return sendEmailCode(db, settings, address, 'login');
}

async function sendEmailCode(db, settings, address, purpose) {
  const reservation = await reserveCodeSend(db, `email:${address}`, settings.timeoutMs * 10 + 30_000, async (tx, now) => {
    const recent = await tx.get('SELECT last_sent_at FROM email_codes WHERE email = ?', [address]);
    if (recent && now - Number(recent.last_sent_at) < settings.resendSeconds * 1000) {
      throw new HttpError(429, '发送过于频繁，请稍后再试');
    }
  });
  if (!reservation) throw new HttpError(429, '正在发送验证码，请稍后再试');
  const code = mailCode(settings.codeLength);
  // 文案要说清用途：这封邮件可以直接登录账号，与「绑定邮箱」的措辞分开。
  const mail = buildCodeMail(code, settings.ttlMs, purpose === 'login' ? {
    title: '你正在登录或注册晚风课表账号，验证码为：',
    footer: '若非本人操作，请忽略本邮件，你的邮箱不会被使用。'
  } : undefined);
  try {
    await sendMail(settings, { to: address, subject: mail.subject, text: mail.text });
  } catch (error) {
    if (error.deliveryRejected) await releaseCodeSend(db, reservation);
    throw error;
  }
  const saved = await finishCodeSend(db, reservation, (tx, now) => tx.run('INSERT INTO email_codes(email, code_hash, expires_at, attempts, last_sent_at, purpose) ' +
    'VALUES(?, ?, ?, 0, ?, ?) ON DUPLICATE KEY UPDATE code_hash = VALUES(code_hash), ' +
    'expires_at = VALUES(expires_at), attempts = 0, last_sent_at = VALUES(last_sent_at), purpose = VALUES(purpose)',
    [address, tokenHash(code), now + settings.ttlMs, now, purpose]));
  if (!saved) throw new HttpError(503, '验证码发送状态已过期，请重新获取');
  return { resendSeconds: settings.resendSeconds, codeLength: settings.codeLength };
}

/**
 * 校验登录验证码并返回 users 行；邮箱没有主人就建号。
 *
 * 事务边界：验证码的消费与建号必须一起成立，否则并发下会出现「码已销毁但账号没建」。
 */
async function loginWithEmailCode(db, env, form) {
  const address = emailAddress(form.email);
  const code = codeValue(form.code);
  const uid = await db.transaction(async (tx) => {
    if (!await checkEmailCode(tx, address, code, 'login')) return null;
    await tx.run('DELETE FROM email_codes WHERE email = ?', [address]);
    return ensureEmailUser(tx, address);
  });
  if (uid === null) throw new HttpError(403, '验证码错误或已失效');
  const user = await db.get('SELECT * FROM users WHERE id = ?', [uid]);
  if (!user || user.disabled) throw new HttpError(403, '账号已停用');
  return user;
}

/**
 * 取邮箱的主人；没有就建一个。
 *
 * 邮箱可能已经绑在别的账号上（用户先登录、再到设置里绑过邮箱），这种情况登录要
 * 进入那个原账号，而不是另建新号 —— 与手机号登录的语义一致。
 */
async function ensureEmailUser(tx, address) {
  const bound = await tx.get('SELECT ue.uid, u.disabled FROM user_emails ue JOIN users u ON u.id = ue.uid WHERE ue.email = ?', [address]);
  if (bound) {
    if (bound.disabled) throw new HttpError(403, '账号已停用');
    return Number(bound.uid);
  }
  const name = '邮箱' + crypto.randomBytes(4).toString('hex');
  try {
    const result = await tx.run('INSERT INTO users(name, created_at) VALUES(?, ?)', [name, Date.now()]);
    const uid = Number(result.insertId);
    const now = Date.now();
    await tx.run('INSERT INTO user_emails(uid, email, verified, created_at, updated_at) VALUES(?, ?, 1, ?, ?)',
      [uid, address, now, now]);
    return uid;
  } catch (error) {
    if (error.code !== 'ER_DUP_ENTRY') throw error;
    // 并发下另一个请求刚建号/绑邮箱：回查一次，沿用已存在的账号。
    const again = await tx.get('SELECT ue.uid FROM user_emails ue WHERE ue.email = ?', [address]);
    if (!again) throw error;
    return Number(again.uid);
  }
}

module.exports = {
  PURPOSES, CODE_ATTEMPTS,
  emailAddress, codeValue, checkEmailCode, requestLoginCode, sendEmailCode, loginWithEmailCode, ensureEmailUser,
  checkIpRate, clientIp, resetRateLimits
};
