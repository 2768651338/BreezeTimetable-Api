'use strict';

class HttpError extends Error {
  constructor(status, message, code = status) { super(message); this.status = status; this.code = code; }
}

function text(value, max, name, required = false) {
  if (typeof value !== 'string') throw new HttpError(400, `${name}格式无效`);
  const result = value.trim();
  if (required && !result) throw new HttpError(400, `${name}不能为空`);
  if (Buffer.byteLength(result) > max || /[\u0000-\u001f\u007f]/.test(result)) throw new HttpError(400, `${name}长度或格式无效`);
  return result;
}

/**
 * 课件页面、教务页面与 AI 输入是多行文本，必须允许换行与制表符。
 * text() 拒绝全部 C0 控制符，不能用于这些内容字段；此函数只拒绝 NUL、
 * 其余不可见控制符与 DEL，保留 \t \n \r，避免真实课表内容被判为格式无效。
 */
function multilineText(value, max, name, required = false) {
  if (typeof value !== 'string') throw new HttpError(400, `${name}格式无效`);
  const result = value.trim();
  if (required && !result) throw new HttpError(400, `${name}不能为空`);
  if (Buffer.byteLength(result) > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(result)) {
    throw new HttpError(400, `${name}长度或格式无效`);
  }
  return result;
}

function safeJson(value, maxBytes = 4_000_000) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > maxBytes) throw new HttpError(413, '课表数据过大');
  let data;
  try { data = JSON.parse(value); } catch { throw new HttpError(400, '课表数据格式无效'); }
  validateJson(data, 0);
  return data;
}

function validateJson(value, depth) {
  if (depth > 100) throw new HttpError(400, '课表数据嵌套过深');
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (Array.isArray(value)) { value.forEach((item) => validateJson(item, depth + 1)); return; }
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    Object.values(value).forEach((item) => validateJson(item, depth + 1)); return;
  }
  throw new HttpError(400, '课表数据格式无效');
}

async function readBody(req, limit = 5_000_000) {
  const length = Number(req.headers['content-length'] || 0);
  if (length > limit) throw new HttpError(413, '请求内容过大');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, '请求内容过大');
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString('utf8');
  if (!body) return {};
  const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded') throw new HttpError(415, '仅支持表单请求');
  const result = {};
  for (const [key, value] of new URLSearchParams(body)) {
    if (Object.hasOwn(result, key)) throw new HttpError(400, '请求参数重复');
    result[key] = value;
  }
  return result;
}

function send(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(payload),
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', ...headers });
  res.end(payload);
}

function ok(res, data, extra = {}) { send(res, 200, { code: 1, data, msg: 'success', ...extra }); }
function fail(res, status, msg, code = status, extra = {}) { send(res, status, { code, msg, ...extra }); }

module.exports = { HttpError, text, multilineText, safeJson, readBody, send, ok, fail };
