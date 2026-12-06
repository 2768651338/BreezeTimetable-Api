'use strict';

const crypto = require('node:crypto');
const { HttpError } = require('./http');
const { isSmsSettingKey, resolveSmsSettings, sendSmsCode } = require('./sms');
const { isMailSettingKey, resolveMailSettings } = require('./mail');

async function request(url, options = {}, timeout = 15000) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' && process.env.NODE_ENV === 'production') throw new HttpError(503, '第三方服务必须配置 HTTPS');
  const response = await fetch(parsed, { ...options, signal: AbortSignal.timeout(timeout), redirect: 'error' });
  const content = await response.text();
  if (content.length > 4_000_000) throw new HttpError(502, '第三方响应过大');
  if (!response.ok) throw new HttpError(502, '第三方服务请求失败');
  try { return JSON.parse(content); } catch { throw new HttpError(502, '第三方响应格式无效'); }
}

/**
 * 发送短信验证码。
 *
 * 短信是第三方付费能力，没有任何开发绕过：后台没配好就是 503，
 * 既有的「请使用账号密码登录」文案保持不变，客户端与测试都依赖它。
 */
async function sendSms(db, phone, env = process.env) {
  const settings = await resolveSmsSettings(env, db);
  return sendSmsCode(db, phone, settings);
}

const AI_SETTING_KEYS = ['ai.baseUrl', 'ai.apiKey', 'ai.model', 'ai.timeoutMs', 'ai.maxInputBytes', 'ai.enabled'];
const AI_DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const AI_DEFAULT_TIMEOUT_MS = 60_000;
const AI_DEFAULT_MAX_INPUT_BYTES = 256 * 1024;

/** 只读 AI 配置键，供公开接口白名单过滤与管理后台使用。 */
function isAiSettingKey(key) {
  return typeof key === 'string' && key.startsWith('ai.');
}

/**
 * 解析 AI 配置：库内配置优先，环境变量作为既有部署的兼容回退。
 * 密钥只在服务端内存中出现，绝不进入任何对外响应。
 */
async function resolveAiSettings(env = process.env, db = null) {
  let saved = {};
  if (db) {
    const rows = await db.all("SELECT setting_key, value FROM app_settings WHERE setting_key LIKE 'ai.%'");
    saved = Object.fromEntries(rows.map((row) => [row.setting_key, row.value]));
  }
  const pick = (dbKey, envKey) => {
    const dbValue = saved[dbKey];
    if (typeof dbValue === 'string' && dbValue.trim()) return dbValue.trim();
    const envValue = env[envKey];
    return typeof envValue === 'string' && envValue.trim() ? envValue.trim() : '';
  };
  const baseUrl = pick('ai.baseUrl', 'AI_BASE_URL') || AI_DEFAULT_BASE_URL;
  const apiKey = pick('ai.apiKey', 'AI_API_KEY');
  const model = pick('ai.model', 'AI_MODEL');
  const timeoutMs = Number(saved['ai.timeoutMs'] || env.AI_TIMEOUT_MS || AI_DEFAULT_TIMEOUT_MS);
  const maxInputBytes = Number(saved['ai.maxInputBytes'] || AI_DEFAULT_MAX_INPUT_BYTES);
  const disabled = String(saved['ai.enabled'] || '').trim() === '0';
  return {
    configured: Boolean(apiKey && model) && !disabled,
    baseUrl,
    apiKey,
    model,
    timeoutMs: Number.isSafeInteger(timeoutMs) && timeoutMs >= 5000 && timeoutMs <= 180000 ? timeoutMs : AI_DEFAULT_TIMEOUT_MS,
    maxInputBytes: Number.isSafeInteger(maxInputBytes) && maxInputBytes >= 32 * 1024 && maxInputBytes <= 1024 * 1024 ? maxInputBytes : AI_DEFAULT_MAX_INPUT_BYTES,
    source: saved['ai.apiKey'] ? 'database' : (env.AI_API_KEY ? 'environment' : 'none')
  };
}

async function aiSuggest(context, env, db = null) {
  const settings = await resolveAiSettings(env, db);
  if (!settings.configured) throw new HttpError(503, 'AI 服务尚未配置');
  const body = await request(`${settings.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST', headers: { Authorization: `Bearer ${settings.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: settings.model, temperature: 0, response_format: { type: 'json_object' }, messages: [
      { role: 'system', content: '提取用户提供的教务课表。仅输出 JSON：{"courses":[{"courseName":"","teacher":"","location":"","dayIndex":0,"sections":{"start":1,"end":2},"weeks":[{"start":1,"end":16}]}]}。dayIndex 周一为0，周日为6；保留全部课程，不编造信息。' },
      { role: 'user', content: context }
    ] })
  }, settings.timeoutMs);
  const content = body.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content) throw new HttpError(502, 'AI 未返回有效内容');
  return content;
}

/** 只读第三方集成配置键，供公开接口白名单过滤使用。 */
const INTEGRATION_PREFIXES = ['ai.', 'sms.', 'univerify.', 'campus.', 'push.', 'mail.'];

function isIntegrationSettingKey(key) {
  return typeof key === 'string' && INTEGRATION_PREFIXES.some((prefix) => key.startsWith(prefix));
}

async function savedSettings(db, prefix) {
  if (!db) return {};
  const rows = await db.all('SELECT setting_key, value FROM app_settings WHERE setting_key LIKE ?', [prefix + '%']);
  return Object.fromEntries(rows.map((row) => [row.setting_key, row.value]));
}

function picker(saved, env) {
  return (dbKey, envKey) => {
    const dbValue = saved[dbKey];
    if (typeof dbValue === 'string' && dbValue.trim()) return dbValue.trim();
    const envValue = env[envKey];
    return typeof envValue === 'string' && envValue.trim() ? envValue.trim() : '';
  };
}

/**
 * 一键登录（本机号码）配置。客户端是否显示入口由后台开关决定，
 * SDK 是否打进安装包是另一件事，由客户端自己判断。
 *
 * 两种服务端协议：
 * - gateway（默认，旧）：自建网关，body 带 appId/appKey，sign = HMAC(secret, appId\nappKey\ntimestamp\nopenid)
 * - unicloud：DCloud 云函数 URL 化，body 不带 appId/appKey，
 *   sign = HMAC(secret, access_token + openid + timestamp + (appid ? ':' + appid : ''))
 *   云函数版本差异：线上旧版只认三段签名（不追加 appid），所以保持默认不传 appid 最稳。
 */
const UNIVERIFY_PROTOCOL_URLS = {
  // 云枢课表当前使用的云函数 URL 化地址。换服务空间时改这里，或在后台直接覆盖。
  unicloud: 'https://env-00jy6kcwiey0.dev-hz.cloudbasefunction.cn/univerify-login',
  // 自建网关没有通用地址，只能由使用者填写。
  gateway: ''
};
async function resolveUniVerifySettings(env = process.env, db = null) {
  const saved = await savedSettings(db, 'univerify.');
  const pick = picker(saved, env);
  const protocol = pick('univerify.protocol', 'UNIVERIFY_PROTOCOL');
  const settings = {
    protocol: protocol === 'unicloud' ? 'unicloud' : 'gateway',
    verifyUrl: pick('univerify.verifyUrl', 'UNIVERIFY_VERIFY_URL') || UNIVERIFY_PROTOCOL_URLS[protocol === 'unicloud' ? 'unicloud' : 'gateway'],
    appId: pick('univerify.appId', 'UNIVERIFY_APP_ID'),
    appKey: pick('univerify.appKey', 'UNIVERIFY_APP_KEY'),
    appSecret: pick('univerify.appSecret', 'UNIVERIFY_APP_SECRET'),
    enabled: String(saved['univerify.enabled'] || '1').trim() !== '0'
  };
  // 云函数协议不需要 appId/appKey（appid 由云函数内部固定），只要地址和签名密钥。
  settings.configured = settings.protocol === 'unicloud'
    ? Boolean(settings.enabled && settings.verifyUrl && settings.appSecret)
    : Boolean(settings.enabled && settings.verifyUrl && settings.appId && settings.appKey && settings.appSecret);
  settings.source = saved['univerify.appSecret'] || saved['univerify.verifyUrl'] ? 'database'
    : (env.UNIVERIFY_APP_SECRET || env.UNIVERIFY_VERIFY_URL ? 'environment' : 'none');
  return settings;
}

/** 云枢校园授权服务地址。客户端回调地址与 client id 固定，不允许后台改动。 */
async function resolveCampusSettings(env = process.env, db = null) {
  const saved = await savedSettings(db, 'campus.');
  const pick = picker(saved, env);
  const settings = {
    baseUrl: pick('campus.baseUrl', 'CAMPUS_API_BASE_URL'),
    enabled: String(saved['campus.enabled'] || '1').trim() !== '0'
  };
  settings.configured = Boolean(settings.enabled && settings.baseUrl);
  settings.source = saved['campus.baseUrl'] ? 'database' : (env.CAMPUS_API_BASE_URL ? 'environment' : 'none');
  return settings;
}

/** 个推（推送）配置。服务端下发尚未实现，这里只做配置存取与后台展示。 */
async function resolvePushSettings(env = process.env, db = null) {
  const saved = await savedSettings(db, 'push.');
  const pick = picker(saved, env);
  const settings = {
    appId: pick('push.appId', 'GETUI_APP_ID'),
    appKey: pick('push.appKey', 'GETUI_APP_KEY'),
    masterSecret: pick('push.masterSecret', 'GETUI_MASTER_SECRET'),
    enabled: String(saved['push.enabled'] || '1').trim() !== '0'
  };
  settings.configured = Boolean(settings.enabled && settings.appId && settings.appKey && settings.masterSecret);
  settings.source = saved['push.masterSecret'] || saved['push.appId'] ? 'database'
    : (env.GETUI_MASTER_SECRET || env.GETUI_APP_ID ? 'environment' : 'none');
  return settings;
}

async function verifyUniVerify(form, env, db = null) {
  const settings = await resolveUniVerifySettings(env, db);
  const { verifyUrl: url, appId: id, appKey: key, appSecret: secret } = settings;
  if (!settings.configured || !url || !secret) throw new HttpError(503, '本机号码登录尚未配置');
  const timestamp = String(Date.now());
  let payload;
  if (settings.protocol === 'unicloud') {
    // 云函数协议：只送 token/openid/时间戳/签名。appid 不带——线上旧版云函数见到 appid
    // 会按「追加 :appid」校验签名与本实现不符，且其内部 APPID 常量已指向本应用。
    // access_token 在 URL 化传参中保持下划线原样（云函数解构的就是这个名字）。
    const sign = crypto.createHmac('sha256', secret)
      .update(`${form.access_token}${form.openid}${timestamp}`).digest('hex');
    payload = { access_token: form.access_token, openid: form.openid, timestamp, sign };
  } else {
    if (!id || !key) throw new HttpError(503, '本机号码登录尚未配置');
    const sign = crypto.createHmac('sha256', secret).update(`${id}\n${key}\n${timestamp}\n${form.openid}`).digest('hex');
    payload = { appId: id, appKey: key, timestamp, sign, accessToken: form.access_token, openId: form.openid };
  }
  const data = await request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload) });
  // 云函数业务失败也回 HTTP 200，错误码在 body 里，必须显式判断。
  if (data && data.code !== undefined && Number(data.code) !== 0) {
    throw new HttpError(502, typeof data.msg === 'string' && data.msg ? `一键登录失败：${data.msg}` : '一键登录失败');
  }
  const phone = data.phone || data.phoneNumber || data.data?.phone || data.data?.phoneNumber;
  if (typeof phone !== 'string' || !/^1[3-9]\d{9}$/.test(phone.replace(/^\+86/, ''))) throw new HttpError(502, '运营商未返回有效手机号');
  return `+86${phone.replace(/^\+86/, '')}`;
}

module.exports = {
  request, sendSms, aiSuggest, verifyUniVerify,
  UNIVERIFY_PROTOCOL_URLS,
  AI_SETTING_KEYS, AI_DEFAULT_MAX_INPUT_BYTES, isAiSettingKey, resolveAiSettings,
  isSmsSettingKey, resolveSmsSettings, resolveMailSettings, isMailSettingKey,
  isIntegrationSettingKey, resolveUniVerifySettings, resolveCampusSettings, resolvePushSettings
};
