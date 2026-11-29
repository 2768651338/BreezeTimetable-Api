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

async function aiSuggest(context, env) {
  if (!env.AI_API_KEY || !env.AI_MODEL) throw new HttpError(503, 'AI 服务尚未配置');
  const body = await request(`${(env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '')}/chat/completions`, {
    method: 'POST', headers: { Authorization: `Bearer ${env.AI_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: env.AI_MODEL, temperature: 0, response_format: { type: 'json_object' }, messages: [
      { role: 'system', content: '提取用户提供的教务课表。仅输出 JSON：{"courses":[{"courseName":"","teacher":"","location":"","dayIndex":0,"sections":{"start":1,"end":2},"weeks":[{"start":1,"end":16}]}]}。dayIndex 周一为0，周日为6；保留全部课程，不编造信息。' },
      { role: 'user', content: context }
    ] })
  }, 120000);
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

module.exports = { request, sendSms, aiSuggest, verifyUniVerify };
