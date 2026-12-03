'use strict';

const crypto = require('node:crypto');
const { HttpError } = require('./http');

async function request(url, options = {}, timeout = 15000) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' && process.env.NODE_ENV === 'production') throw new HttpError(503, '第三方服务必须配置 HTTPS');
  const response = await fetch(parsed, { ...options, signal: AbortSignal.timeout(timeout), redirect: 'error' });
  const content = await response.text();
  if (content.length > 4_000_000) throw new HttpError(502, '第三方响应过大');
  if (!response.ok) throw new HttpError(502, '第三方服务请求失败');
  try { return JSON.parse(content); } catch { throw new HttpError(502, '第三方响应格式无效'); }
}

async function sendSms(db, phone) {
  const row = await db.get('SELECT last_sent_at FROM sms_codes WHERE phone = ?', [phone]);
  const now = Date.now();
  if (row && now - row.last_sent_at < 60_000) throw new HttpError(429, '发送过于频繁，请稍后再试');
  // SMS must be supplied by an independently configured provider; there is no development bypass.
  throw new HttpError(503, '短信服务尚未配置，请使用账号密码登录');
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

async function verifyUniVerify(form, env) {
  const { UNIVERIFY_VERIFY_URL: url, UNIVERIFY_APP_ID: id, UNIVERIFY_APP_KEY: key, UNIVERIFY_APP_SECRET: secret } = env;
  if (!url || !id || !key || !secret) throw new HttpError(503, '本机号码登录尚未配置');
  const timestamp = String(Date.now());
  const sign = crypto.createHmac('sha256', secret).update(`${id}\n${key}\n${timestamp}\n${form.openid}`).digest('hex');
  const data = await request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appId: id, appKey: key, timestamp, sign, accessToken: form.access_token, openId: form.openid }) });
  const phone = data.phone || data.phoneNumber || data.data?.phone || data.data?.phoneNumber;
  if (typeof phone !== 'string' || !/^1[3-9]\d{9}$/.test(phone.replace(/^\+86/, ''))) throw new HttpError(502, '运营商未返回有效手机号');
  return `+86${phone.replace(/^\+86/, '')}`;
}

module.exports = {
  request, sendSms, aiSuggest, verifyUniVerify,
  AI_SETTING_KEYS, AI_DEFAULT_MAX_INPUT_BYTES, isAiSettingKey, resolveAiSettings
};
