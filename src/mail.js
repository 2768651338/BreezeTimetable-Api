'use strict';

const crypto = require('node:crypto');
const net = require('node:net');
const tls = require('node:tls');
const { HttpError } = require('./http');
const { decodeSettings } = require('./setting-secrets');

/**
 * 邮件发信。
 *
 * 这里刻意手写一个最小 SMTP 客户端，而不是引入 nodemailer：
 * 整个服务端只依赖 mysql2 一个包，为了一封验证码邮件再多带一棵依赖树不划算，
 * 而验证码邮件只需要 EHLO / STARTTLS / AUTH / MAIL / RCPT / DATA / QUIT 这几条命令。
 *
 * 另一种 provider 是 custom：把邮件交给自建 HTTP 网关，适合没有 SMTP 端口的环境。
 */
const MAIL_PROVIDERS = ['smtp', 'custom'];
const MAIL_DEFAULTS = {
  provider: 'smtp',
  port: 465,
  secure: true,
  ttlMs: 5 * 60_000,
  resendSeconds: 60,
  timeoutMs: 15_000,
  fromName: '晚风课表',
  codeLength: 6
};

function isMailSettingKey(key) {
  return typeof key === 'string' && key.startsWith('mail.');
}

function clampInt(value, fallback, min, max) {
  const result = Number(value);
  return Number.isSafeInteger(result) && result >= min && result <= max ? result : fallback;
}

function flag(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  return String(value).trim() !== '0';
}

/** 只接受规范的邮箱地址；长度与字符集都是 RFC 5321 的保守子集。 */
function mailAddress(value) {
  if (typeof value !== 'string') return '';
  const address = value.trim().toLowerCase();
  if (address.length < 3 || address.length > 320) return '';
  if (/[\u0000-\u001f\u007f\s]/.test(address)) return '';
  return /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(address)
    ? address : '';
}

/**
 * 解析邮件配置：库内配置优先，环境变量作为既有部署的兼容回退。
 * 密码只在服务端内存出现，绝不进入任何对外响应。
 */
async function resolveMailSettings(env = process.env, db = null) {
  let saved = {};
  if (db) {
    const rows = await db.all("SELECT setting_key, value FROM app_settings WHERE setting_key LIKE 'mail.%'");
    saved = decodeSettings(env, rows);
  }
  const pick = (dbKey, envKey) => {
    const dbValue = saved[dbKey];
    if (typeof dbValue === 'string' && dbValue.trim()) return dbValue.trim();
    const envValue = env[envKey];
    return typeof envValue === 'string' && envValue.trim() ? envValue.trim() : '';
  };
  const provider = pick('mail.provider', 'MAIL_PROVIDER');
  const settings = {
    provider: MAIL_PROVIDERS.includes(provider) ? provider : MAIL_DEFAULTS.provider,
    host: pick('mail.host', 'MAIL_HOST'),
    port: clampInt(saved['mail.port'] || env.MAIL_PORT, MAIL_DEFAULTS.port, 1, 65535),
    secure: flag(saved['mail.secure'] ?? env.MAIL_SECURE, MAIL_DEFAULTS.secure),
    username: pick('mail.username', 'MAIL_USERNAME'),
    password: pick('mail.password', 'MAIL_PASSWORD'),
    from: pick('mail.from', 'MAIL_FROM') || pick('mail.username', 'MAIL_USERNAME'),
    fromName: pick('mail.fromName', 'MAIL_FROM_NAME') || MAIL_DEFAULTS.fromName,
    baseUrl: pick('mail.baseUrl', 'MAIL_BASE_URL'),
    ttlMs: clampInt(saved['mail.ttlMs'] || env.MAIL_TTL_MS, MAIL_DEFAULTS.ttlMs, 60_000, 30 * 60_000),
    resendSeconds: clampInt(saved['mail.resendSeconds'] || env.MAIL_RESEND_SECONDS, MAIL_DEFAULTS.resendSeconds, 10, 600),
    timeoutMs: clampInt(saved['mail.timeoutMs'] || env.MAIL_TIMEOUT_MS, MAIL_DEFAULTS.timeoutMs, 3_000, 60_000),
    codeLength: clampInt(saved['mail.codeLength'] || env.MAIL_CODE_LENGTH, MAIL_DEFAULTS.codeLength, 4, 8),
    enabled: String(saved['mail.enabled'] || '1').trim() !== '0'
  };
  settings.from = mailAddress(settings.from);
  settings.configured = Boolean(settings.enabled && (
    settings.provider === 'custom'
      ? settings.baseUrl && mailAddress(settings.from)
      : settings.host && mailAddress(settings.from)
  ));
  settings.source = saved['mail.host'] || saved['mail.password'] ? 'database'
    : (env.MAIL_HOST || env.MAIL_PASSWORD ? 'environment' : 'none');
  return settings;
}

/** RFC 2047 编码：主题里有中文时必须编码，否则某些服务端会把它当 8bit 乱码。 */
function encodeHeader(value) {
  const text = String(value || '').replace(/[\r\n]+/g, ' ');
  if (!/[^\x20-\x7e]/.test(text)) return text;
  return `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`;
}

/** base64 正文按 76 字符折行，避免超过 SMTP 单行 998 octet 上限。 */
function wrapBase64(value) {
  return Buffer.from(value, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
}

function buildMessage(settings, { to, subject, text }) {
  const domain = (settings.from.split('@')[1] || 'localhost').replace(/[^a-z0-9.-]/g, '');
  const headers = [
    `From: ${encodeHeader(settings.fromName)} <${settings.from}>`,
    `To: <${to}>`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${domain || 'localhost'}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    'Auto-Submitted: auto-generated'
  ];
  return `${headers.join('\r\n')}\r\n\r\n${wrapBase64(text)}`;
}

/** 一个只够用的 SMTP 会话：按行读响应，支持 250-xxx 多行续行。 */
class SmtpSession {
  constructor(socket, timeoutMs) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;
    this.buffer = '';
    this.waiters = [];
    this.failure = null;
    this.socket.setEncoding('utf8');
    this.socket.on('data', (chunk) => { this.buffer += chunk; this.flush(); });
    this.socket.on('error', (error) => this.abort(error));
    this.socket.on('close', () => this.abort(new Error('连接已关闭')));
    this.socket.setTimeout(timeoutMs, () => this.abort(new Error('响应超时')));
  }

  abort(error) {
    if (!this.failure) this.failure = error;
    while (this.waiters.length) this.waiters.shift().reject(error);
    this.socket.destroy();
  }

  flush() {
    while (this.waiters.length) {
      const end = this.findResponseEnd();
      if (end < 0) return;
      const raw = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end);
      const codes = raw.split('\r\n').filter(Boolean).map((line) => Number(line.slice(0, 3)));
      this.waiters.shift().resolve({ code: codes[codes.length - 1], text: raw });
    }
  }

  /** 只有最后一行是 `NNN ` 才算响应结束；`NNN-` 是续行。 */
  findResponseEnd() {
    let index = 0;
    for (;;) {
      const next = this.buffer.indexOf('\r\n', index);
      if (next < 0) return -1;
      if (this.buffer.length >= index + 4 && this.buffer[index + 3] === ' ') return next + 2;
      index = next + 2;
    }
  }

  read() {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  async expect(codes, action) {
    const response = await this.read();
    if (!codes.includes(response.code)) {
      // 服务端错误详情有帮助，但不能把 AUTH 行里的密码回显出去。
      const error = new HttpError(502, `邮件服务${action}失败（${response.code}）`);
      error.deliveryRejected = response.code >= 400 && response.code < 600;
      throw error;
    }
    return response;
  }

  async command(line, codes, action) {
    this.socket.write(`${line}\r\n`);
    return this.expect(codes, action);
  }

  async write(chunk) {
    this.socket.write(chunk);
  }
}

function connect(settings) {
  return new Promise((resolve, reject) => {
    const options = { host: settings.host, port: settings.port };
    const socket = settings.secure
      ? tls.connect({ ...options, servername: settings.host }, () => resolve(socket))
      : net.connect(options, () => resolve(socket));
    const fail = (error) => { socket.destroy(); reject(error); };
    socket.once('error', fail);
    socket.setTimeout(settings.timeoutMs, () => { socket.destroy(); reject(new Error('连接超时')); });
  });
}

function upgradeToTls(socket, settings) {
  return new Promise((resolve, reject) => {
    const secured = tls.connect({ socket, servername: settings.host }, () => resolve(secured));
    secured.once('error', reject);
    secured.setTimeout(settings.timeoutMs, () => { secured.destroy(); reject(new Error('TLS 握手超时')); });
  });
}

async function smtpSend(settings, message) {
  if (settings.configured && !settings.host) throw new HttpError(503, '邮箱服务尚未配置，请联系管理员');
  let socket;
  try {
    socket = await connect(settings);
  } catch (error) {
    throw new HttpError(502, error?.message === '连接超时' ? '邮件服务连接超时' : '邮件服务连接失败');
  }
  let session = new SmtpSession(socket, settings.timeoutMs);
  try {
    await session.expect([220], '握手');
    const ehlo = async (target) => {
      target.socket.write('EHLO wanfeng-timetable\r\n');
      return target.expect([250], '握手');
    };
    let capabilities = await ehlo(session);
    if (!settings.secure) {
      if (!/\bSTARTTLS\b/i.test(capabilities.text)) throw new HttpError(502, '邮件服务未提供 STARTTLS');
      session.socket.write('STARTTLS\r\n');
      await session.expect([220], 'STARTTLS');
      socket = await upgradeToTls(session.socket, settings);
      session = new SmtpSession(socket, settings.timeoutMs);
      capabilities = await ehlo(session);
    }
    if (settings.username) {
      if (/\bAUTH\b[^\r\n]*\bPLAIN\b/i.test(capabilities.text)) {
        const token = Buffer.from(`\u0000${settings.username}\u0000${settings.password}`, 'utf8').toString('base64');
        await session.command(`AUTH PLAIN ${token}`, [235], '认证');
      } else if (/\bAUTH\b[^\r\n]*\bLOGIN\b/i.test(capabilities.text)) {
        await session.command('AUTH LOGIN', [334], '认证');
        await session.command(Buffer.from(settings.username, 'utf8').toString('base64'), [334], '认证');
        await session.command(Buffer.from(settings.password, 'utf8').toString('base64'), [235], '认证');
      } else {
        throw new HttpError(502, '邮件服务不支持账号认证');
      }
    }
    await session.command(`MAIL FROM:<${settings.from}>`, [250], '发送');
    await session.command(`RCPT TO:<${message.to}>`, [250, 251], '发送');
    await session.command('DATA', [354], '发送');
    // 正文以 base64 编码，理论上不会出现单独的 "." 行；仍按 SMTP 规则补一个终止行。
    session.socket.write(`${message.data}\r\n.\r\n`);
    await session.expect([250], '发送');
    session.socket.write('QUIT\r\n');
    return { messageId: message.id };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, error?.message === '响应超时' ? '邮件服务响应超时' : '邮件服务发送失败');
  } finally {
    session.socket.destroy();
  }
}

async function customSend(settings, message) {
  if (!settings.configured) throw new HttpError(503, '邮箱服务尚未配置，请联系管理员');
  const parsed = new URL(settings.baseUrl);
  if (parsed.protocol !== 'https:' && process.env.NODE_ENV === 'production') {
    throw new HttpError(503, '邮件服务必须配置 HTTPS');
  }
  const body = new URLSearchParams({ to: message.to, subject: message.subject, text: message.text,
    from: settings.from, fromName: settings.fromName });
  let response;
  try {
    response = await fetch(parsed, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(settings.timeoutMs),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  } catch (error) {
    throw new HttpError(502, error?.name === 'TimeoutError' ? '邮件服务响应超时' : '邮件服务请求失败');
  }
  const content = await response.text();
  if (content.length > 1_000_000) throw new HttpError(502, '邮件服务响应过大');
  if (!response.ok) throw new HttpError(502, '邮件服务请求失败');
  return { messageId: crypto.randomUUID() };
}

/** 发送一封纯文本邮件。调用方负责校验地址，这里再兜一次底。 */
async function sendMail(settings, { to, subject, text }) {
  const address = mailAddress(to);
  if (!address) throw new HttpError(400, '邮箱格式无效');
  if (!settings.configured) throw new HttpError(503, '邮箱服务尚未配置，请联系管理员');
  const message = { to: address, subject, text, data: buildMessage(settings, { to: address, subject, text }), id: crypto.randomUUID() };
  return settings.provider === 'custom' ? customSend(settings, message) : smtpSend(settings, message);
}

/** 验证码邮件正文；抽成纯函数便于单测直接断言文案与位数。 */
/**
 * 验证码邮件正文。
 *
 * 同一张 email_codes 表承载两种用途：绑定已登录账号的邮箱、以及凭邮箱登录/注册。
 * 两者必须在邮件里说清楚，用户才知道这个码能做什么；文案由调用方传入，
 * 默认保持原有的「绑定邮箱」措辞，不动既有行为。
 */
function buildCodeMail(code, ttlMs, options = {}) {
  const minutes = Math.max(1, Math.round(ttlMs / 60_000));
  const title = typeof options.title === 'string' && options.title.trim()
    ? options.title.trim() : '你正在为晚风课表账号绑定邮箱，验证码为：';
  const footer = typeof options.footer === 'string' && options.footer.trim()
    ? options.footer.trim() : '若非本人操作，请忽略本邮件。';
  return {
    subject: '晚风课表邮箱验证码',
    text: [
      title,
      '',
      code,
      '',
      `${minutes} 分钟内有效。${footer}`,
      '',
      '晚风课表'
    ].join('\r\n')
  };
}

function mailCode(length) {
  return String(crypto.randomInt(0, 10 ** length)).padStart(length, '0');
}

module.exports = {
  MAIL_PROVIDERS, MAIL_DEFAULTS,
  isMailSettingKey, mailAddress, resolveMailSettings, sendMail, buildCodeMail, buildMessage, encodeHeader, mailCode, wrapBase64
};
