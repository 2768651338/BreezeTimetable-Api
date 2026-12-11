'use strict';

const crypto = require('node:crypto');
const { HttpError } = require('./http');
const { decodeSettings } = require('./setting-secrets');
const { tokenHash, reserveCodeSend, finishCodeSend } = require('./db');

/**
 * 短信服务商。
 *
 * 每一家的请求体差异都封装在 templates 里，resolveSmsSettings() 只负责把
 * 「库内配置优先、环境变量回退」的结果归一成一个对象，业务代码不感知厂商。
 * 生产环境强制 HTTPS：验证码明文要经过第三方，走 HTTP 等于把码公开。
 */
const SMS_PROVIDERS = ['luosimao', 'submail', 'aliyun', 'unicloud', 'custom'];

const SMS_DEFAULTS = {
  provider: 'luosimao',
  baseUrl: 'https://sms-api.luosimao.com/v1/send.json',
  codeLength: 6,
  ttlMs: 5 * 60_000,
  resendSeconds: 60,
  timeoutMs: 15_000,
  templateParam: '',
  signName: ''
};
const SMS_PROVIDER_URLS = {
  luosimao: 'https://sms-api.luosimao.com/v1/send.json',
  submail: 'https://api-v4.mysubmail.com/sms/message/send.json',
  aliyun: 'https://dysmsapi.aliyuncs.com/',
  // 云枢课表当前使用的云函数 URL 化地址。换服务空间时改这里，或在后台直接覆盖。
  unicloud: 'https://env-00jy6kcwiey0.dev-hz.cloudbasefunction.cn/yunshu-sms',
  custom: ''
};

/** 只为公开接口白名单过滤与管理后台使用：这些键绝不能出现在 /system/app。 */
function isSmsSettingKey(key) {
  return typeof key === 'string' && key.startsWith('sms.');
}

function clampInt(value, fallback, min, max) {
  const result = Number(value);
  return Number.isSafeInteger(result) && result >= min && result <= max ? result : fallback;
}

/**
 * 阿里云短信走 RPC 风格签名：参数按字典序拼接后 HMAC-SHA1，再 base64。
 * 它的百分号编码和 encodeURIComponent 不一致（空格要 %20、星号要 %2A、波浪号还原），
 * 直接用 encodeURIComponent 会得到 InvalidSignature。
 */
function percentEncode(value) {
  return encodeURIComponent(String(value))
    .replace(/\+/g, '%20')
    .replace(/\*/g, '%2A')
    .replace(/%7E/g, '~');
}

function aliyunUrl(settings, phone, code) {
  const params = {
    AccessKeyId: settings.appKey,
    Action: 'SendSms',
    Format: 'JSON',
    PhoneNumbers: phone.replace(/^\+86/, ''),
    RegionId: 'cn-hangzhou',
    SignName: settings.signName,
    SignatureMethod: 'HMAC-SHA1',
    SignatureNonce: crypto.randomUUID(),
    SignatureVersion: '1.0',
    TemplateCode: settings.templateId,
    TemplateParam: JSON.stringify({ code }),
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    Version: '2017-05-25'
  };
  const canonical = Object.keys(params).sort()
    .map((key) => `${percentEncode(key)}=${percentEncode(params[key])}`).join('&');
  const signature = crypto.createHmac('sha1', `${settings.appSecret}&`)
    .update(`POST&%2F&${percentEncode(canonical)}`).digest('base64');
  return `${(settings.baseUrl || SMS_PROVIDER_URLS.aliyun).replace(/\?$/, '')}?Signature=${percentEncode(signature)}&${canonical}`;
}

/**
 * uniCloud 短信云函数签名。
 *
 * 线上 yunshu-sms 云函数把校验放在 body 里：sign = hex( HMAC-SHA256(secret, phone + templateId + timestamp) )，
 * secret 是云函数常量 SIGN_SECRET，与 DCloud 的 smsKey/smsSecret 无关 —— 后者由云函数所在服务空间身份鉴权。
 * 三段直接拼接，无分隔符也不做 URL 编码，改任何一处都会导致云函数返回 40001 签名校验失败。
 */
function uniCloudSign(secret, phone, templateId, timestamp) {
  return crypto.createHmac('sha256', secret).update(`${phone}${templateId}${timestamp}`, 'utf8').digest('hex');
}

/** 每种服务商的请求描述：{ url, options }，超时统一由 fetch 的 AbortSignal 控制。 */
function buildSmsRequest(settings, phone, code) {
  const timeout = settings.timeoutMs;
  const signal = () => AbortSignal.timeout(timeout);
  if (settings.provider === 'aliyun') {
    return { url: aliyunUrl(settings, phone, code), options: { method: 'POST', signal: signal() } };
  }
  if (settings.provider === 'submail') {
    return {
      url: settings.baseUrl,
      options: {
        method: 'POST', signal: signal(),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          appid: settings.appId,
          to: phone.replace(/^\+86/, ''),
          content: fillTemplate(settings.templateParam || '【晚风课表】验证码 {code}，{minutes} 分钟内有效。', code, settings),
          signature: crypto.createHash('md5').update(settings.appId + settings.appSecret).digest('hex'),
          sign_type: 'md5'
        })
      }
    };
  }
  if (settings.provider === 'unicloud') {
    // uniCloud 云函数 URL 化：JSON body 携带 timestamp/sign，模板变量放 data.code。
    // 云函数成功返回 {code:0}，业务失败也回 200，所以真正的失败判定在 sendSmsCode 里解析 body。
    const bare = phone.replace(/^\+86/, '');
    const timestamp = String(Date.now());
    return {
      url: settings.baseUrl,
      options: {
        method: 'POST', signal: signal(),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: bare,
          templateId: settings.templateId,
          data: { code },
          timestamp,
          sign: uniCloudSign(settings.appSecret, bare, settings.templateId || '', timestamp)
        })
      }
    };
  }
  if (settings.provider === 'custom') {
    // 自建网关：模板占位符 {{phone}} / {{code}}，正文按表单编码提交，最通用的对接方式。
    const body = new URLSearchParams({
      phone: phone.replace(/^\+86/, ''),
      code,
      template: settings.templateParam,
      signName: settings.signName
    });
    return {
      url: settings.baseUrl,
      options: {
        method: 'POST', signal: signal(),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString()
      }
    };
  }
  // 螺丝帽：Basic auth + 表单 mobile/message。
  return {
    url: settings.baseUrl,
    options: {
      method: 'POST', signal: signal(),
      headers: {
        Authorization: `Basic ${Buffer.from(`api:key-${settings.appSecret}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({
        mobile: phone.replace(/^\+86/, ''),
        message: fillTemplate(settings.templateParam || '【晚风课表】验证码 {code}，{minutes} 分钟内有效。', code, settings)
      }).toString()
    }
  };
}

function fillTemplate(template, code, settings) {
  return String(template)
    .replace(/\{code\}/g, code)
    .replace(/\{minutes\}/g, String(Math.max(1, Math.round(settings.ttlMs / 60_000))));
}

/**
 * 解析短信配置：库内配置优先，环境变量作为既有部署的兼容回退。
 * 密钥只在服务端内存出现，绝不进入任何对外响应。
 */
async function resolveSmsSettings(env = process.env, db = null) {
  let saved = {};
  if (db) {
    const rows = await db.all("SELECT setting_key, value FROM app_settings WHERE setting_key LIKE 'sms.%'");
    saved = decodeSettings(env, rows);
  }
  const pick = (dbKey, envKey) => {
    const dbValue = saved[dbKey];
    if (typeof dbValue === 'string' && dbValue.trim()) return dbValue.trim();
    const envValue = env[envKey];
    return typeof envValue === 'string' && envValue.trim() ? envValue.trim() : '';
  };
  const provider = pick('sms.provider', 'SMS_PROVIDER');
  const known = SMS_PROVIDERS.includes(provider) ? provider : SMS_DEFAULTS.provider;
  const settings = {
    provider: known,
    appId: pick('sms.appId', 'SMS_APP_ID'),
    appKey: pick('sms.appKey', 'SMS_APP_KEY'),
    appSecret: pick('sms.appSecret', 'SMS_APP_SECRET'),
    signName: pick('sms.signName', 'SMS_SIGN_NAME'),
    templateId: pick('sms.templateId', 'SMS_TEMPLATE_ID'),
    templateParam: pick('sms.templateParam', 'SMS_TEMPLATE_PARAM'),
    // 自定义网关必须自己给地址；其余厂商回退到各自的官方端点。
    baseUrl: pick('sms.baseUrl', 'SMS_BASE_URL') || SMS_PROVIDER_URLS[known] || '',
    codeLength: clampInt(saved['sms.codeLength'] || env.SMS_CODE_LENGTH, SMS_DEFAULTS.codeLength, 4, 8),
    ttlMs: clampInt(saved['sms.ttlMs'] || env.SMS_TTL_MS, SMS_DEFAULTS.ttlMs, 60_000, 30 * 60_000),
    resendSeconds: clampInt(saved['sms.resendSeconds'] || env.SMS_RESEND_SECONDS, SMS_DEFAULTS.resendSeconds, 10, 600),
    timeoutMs: clampInt(saved['sms.timeoutMs'] || env.SMS_TIMEOUT_MS, SMS_DEFAULTS.timeoutMs, 3_000, 60_000),
    enabled: String(saved['sms.enabled'] || '1').trim() !== '0'
  };
  // 必填项按厂商差异判定，缺一项就不算配置好，避免「保存成功但发不出去」。
  const required = {
    aliyun: () => settings.appKey && settings.appSecret && settings.signName && settings.templateId,
    submail: () => settings.appId && settings.appSecret && settings.templateParam,
    luosimao: () => settings.appSecret,
    // 密钥是云函数的 SIGN_SECRET，模板 ID 必须与 DCloud 控制台一致，地址是云函数 URL 化后的 HTTPS 端点。
    unicloud: () => settings.baseUrl && settings.appSecret && settings.templateId,
    custom: () => settings.baseUrl
  };
  settings.configured = Boolean(settings.enabled && required[settings.provider]?.());
  settings.source = saved['sms.provider'] || saved['sms.appSecret'] || saved['sms.appKey'] ? 'database'
    : (env.SMS_PROVIDER || env.SMS_APP_SECRET || env.SMS_APP_KEY ? 'environment' : 'none');
  return settings;
}

/** 生成数字验证码；补零保证位数固定，前端按位校验不会因前导零截断。 */
function smsCode(length) {
  return String(crypto.randomInt(0, 10 ** length)).padStart(length, '0');
}

/**
 * 发送验证码并落库。
 *
 * 落库必须在发送成功之后：先写库再发送，服务商失败会让用户拿到一个永远不会通过的码，
 * 还会占用同一手机号的重发窗口。
 */
async function sendSmsCode(db, phone, settings) {
  if (!settings.configured) throw new HttpError(503, '短信服务尚未配置，请使用账号密码登录');
  const reservation = await reserveCodeSend(db, `sms:${phone}`, settings.timeoutMs * 4 + 30_000, async (tx, now) => {
    const existing = await tx.get('SELECT last_sent_at FROM sms_codes WHERE phone = ?', [phone]);
    if (existing && now - Number(existing.last_sent_at) < settings.resendSeconds * 1000) {
      throw new HttpError(429, '发送过于频繁，请稍后再试');
    }
  });
  if (!reservation) throw new HttpError(429, '正在发送验证码，请稍后再试');
  const code = await deliverSmsCode(phone, settings);
  const saved = await finishCodeSend(db, reservation, (tx, now) => tx.run('INSERT INTO sms_codes(phone, code_hash, expires_at, attempts, last_sent_at) VALUES(?, ?, ?, 0, ?) ' +
    'ON DUPLICATE KEY UPDATE code_hash = VALUES(code_hash), expires_at = VALUES(expires_at), attempts = 0, last_sent_at = VALUES(last_sent_at)',
  [phone, tokenHash(code), now + settings.ttlMs, now]));
  if (!saved) throw new HttpError(503, '验证码发送状态已过期，请重新获取');
  return { codeLength: settings.codeLength, ttlMs: settings.ttlMs };
}

async function deliverSmsCode(phone, settings) {
  if (!settings.configured) throw new HttpError(503, '短信服务尚未配置，请使用账号密码登录');
  const code = smsCode(settings.codeLength);
  const { url, options } = buildSmsRequest(settings, phone, code);
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' && process.env.NODE_ENV === 'production') {
    throw new HttpError(503, '短信服务必须配置 HTTPS');
  }
  let response;
  try {
    response = await fetch(parsed, { ...options, redirect: 'error' });
  } catch (error) {
    throw new HttpError(502, error?.name === 'TimeoutError' ? '短信服务响应超时' : '短信服务请求失败');
  }
  const content = await response.text();
  if (content.length > 1_000_000) throw new HttpError(502, '短信服务响应过大');
  if (!response.ok) throw new HttpError(502, '短信服务请求失败');
  // uniCloud 云函数把业务失败放在 200 响应体里（签名错、模板不匹配等），
  // 不解析就等于「接口调通了但用户收不到码」，还会白占一次重发窗口。
  if (settings.provider === 'unicloud') {
    let body = null;
    try { body = JSON.parse(content); } catch { throw new HttpError(502, '短信云函数响应格式无效'); }
    if (!body || Number(body.code) !== 0) {
      throw new HttpError(502, typeof body?.msg === 'string' && body.msg ? `短信发送失败：${body.msg}` : '短信发送失败');
    }
  }
  return code;
}

module.exports = {
  SMS_PROVIDERS, SMS_PROVIDER_URLS, SMS_DEFAULTS,
  isSmsSettingKey, resolveSmsSettings, sendSmsCode, deliverSmsCode, buildSmsRequest, smsCode, aliyunUrl, percentEncode
};
