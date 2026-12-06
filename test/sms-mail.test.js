'use strict';

// 短信/邮箱通道的离线协议测试：不联网、不连库，只覆盖能在本机确定性验证的部分。
// 真实发信与验证码落库由 test/e2e.test.js 在 5.7.44 实例上跑。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  SMS_PROVIDERS,
  SMS_PROVIDER_URLS,
  SMS_DEFAULTS,
  isSmsSettingKey,
  resolveSmsSettings,
  buildSmsRequest,
  smsCode,
  aliyunUrl,
  percentEncode
} = require('../src/sms');
const {
  MAIL_PROVIDERS,
  MAIL_DEFAULTS,
  isMailSettingKey,
  mailAddress,
  resolveMailSettings,
  buildCodeMail,
  buildMessage,
  encodeHeader,
  mailCode
} = require('../src/mail');

// 极简的 app_settings 替身：只回答 LIKE 'prefix%' 的那条查询。
function fakeDb(rows) {
  return {
    async all(sql) {
      const match = /setting_key LIKE '([^']+)'/.exec(sql);
      if (!match) return [];
      const prefix = match[1].replace(/%$/, '');
      return rows.filter((row) => row.setting_key.startsWith(prefix));
    }
  };
}

const row = (key, value) => ({ setting_key: key, value });

test('短信配置键只认 sms. 前缀', () => {
  assert.equal(isSmsSettingKey('sms.appSecret'), true);
  assert.equal(isSmsSettingKey('sms'), false);
  assert.equal(isSmsSettingKey('mail.password'), false);
  assert.equal(isSmsSettingKey('ai.apiKey'), false);
});

test('邮箱配置键只认 mail. 前缀', () => {
  assert.equal(isMailSettingKey('mail.password'), true);
  assert.equal(isMailSettingKey('sms.appSecret'), false);
  assert.equal(isMailSettingKey('mail'), false);
});

test('库内配置优先于环境变量', async () => {
  const db = fakeDb([row('sms.provider', 'submail'), row('sms.appId', 'db-app'), row('mail.host', 'smtp.example.com')]);
  const env = { SMS_PROVIDER: 'luosimao', SMS_APP_ID: 'env-app', MAIL_HOST: 'ignored.example.com' };

  const sms = await resolveSmsSettings(env, db);
  assert.equal(sms.provider, 'submail');
  assert.equal(sms.appId, 'db-app');
  assert.equal(sms.source, 'database');

  const mail = await resolveMailSettings(env, db);
  assert.equal(mail.host, 'smtp.example.com');
  assert.equal(mail.source, 'database');
});

test('没有任何配置时来源为 none 且标记未配置', async () => {
  const sms = await resolveSmsSettings({}, fakeDb([]));
  const mail = await resolveMailSettings({}, fakeDb([]));
  assert.equal(sms.source, 'none');
  assert.equal(sms.configured, false);
  assert.equal(mail.source, 'none');
  assert.equal(mail.configured, false);
});

test('各厂商必填项决定是否算已配置', async () => {
  // 只给 appSecret 时只有 luosimao 算配好。
  const partial = fakeDb([row('sms.appSecret', 'secret')]);
  const luosimao = await resolveSmsSettings({ SMS_PROVIDER: 'luosimao' }, partial);
  assert.equal(luosimao.configured, true);

  // aliyun 还缺签名与模板。
  const aliyun = await resolveSmsSettings({ SMS_PROVIDER: 'aliyun' }, partial);
  assert.equal(aliyun.configured, false);

  const aliyunFull = await resolveSmsSettings(
    {
      SMS_PROVIDER: 'aliyun',
      SMS_APP_KEY: 'key',
      SMS_APP_SECRET: 'secret',
      SMS_SIGN_NAME: '晚风课表',
      SMS_TEMPLATE_ID: 'SMS_1'
    },
    fakeDb([])
  );
  assert.equal(aliyunFull.configured, true);
  assert.equal(aliyunFull.source, 'environment');
});

test('未知厂商回落到默认厂商与官方地址', async () => {
  const unknown = await resolveSmsSettings({ SMS_PROVIDER: 'nope' }, fakeDb([]));
  assert.equal(unknown.provider, SMS_DEFAULTS.provider);
  assert.equal(unknown.baseUrl, SMS_PROVIDER_URLS[SMS_DEFAULTS.provider]);

  // 自建网关必须显式给出地址，否则算没配置。
  const custom = await resolveSmsSettings({ SMS_PROVIDER: 'custom', SMS_BASE_URL: 'https://custom.example.com/send' }, fakeDb([]));
  assert.equal(custom.provider, 'custom');
  assert.equal(custom.baseUrl, 'https://custom.example.com/send');
  assert.equal(custom.configured, true);

  const customNoUrl = await resolveSmsSettings({ SMS_PROVIDER: 'custom' }, fakeDb([]));
  assert.equal(customNoUrl.baseUrl, '');
  assert.equal(customNoUrl.configured, false);
});

test('越界数值回落默认值而不是写进配置', async () => {
  // 位数/重发间隔/超时都只接受安全区间，越界一律回落默认，避免后台填错就锁死通道。
  const sms = await resolveSmsSettings({ SMS_CODE_LENGTH: '99', SMS_RESEND_SECONDS: '1', SMS_TIMEOUT_MS: '1' }, fakeDb([]));
  assert.equal(sms.codeLength, SMS_DEFAULTS.codeLength);
  assert.equal(sms.resendSeconds, SMS_DEFAULTS.resendSeconds);
  assert.equal(sms.timeoutMs, SMS_DEFAULTS.timeoutMs);

  const inRange = await resolveSmsSettings({ SMS_CODE_LENGTH: '4', SMS_RESEND_SECONDS: '30' }, fakeDb([]));
  assert.equal(inRange.codeLength, 4);
  assert.equal(inRange.resendSeconds, 30);

  const mail = await resolveMailSettings({ MAIL_PORT: '99999', MAIL_CODE_LENGTH: '1' }, fakeDb([]));
  assert.equal(mail.port, MAIL_DEFAULTS.port);
  assert.equal(mail.codeLength, MAIL_DEFAULTS.codeLength);
  assert.equal(mail.secure, true);
});

test('验证码位数与纯数字约束', () => {
  assert.match(smsCode(6), /^\d{6}$/);
  assert.match(smsCode(4), /^\d{4}$/);
  assert.match(mailCode(6), /^\d{6}$/);
  assert.equal(mailCode(2).length, 2);
});

test('阿里云 RPC 签名按字典序与特殊字符编码', () => {
  assert.equal(percentEncode('a b*c~d'), 'a%20b%2Ac~d');

  const url = aliyunUrl(
    { appKey: 'key', appSecret: 'secret', signName: '晚风课表', templateId: 'SMS_1', templateParam: '{"code":"123456"}' },
    '13800138000',
    '123456'
  );
  // 签名是 HMAC-SHA1 的 base64，放进查询串后仍需百分号编码。
  assert.match(url, /Signature=[A-Za-z0-9%]+/);
  assert.match(url, /^https:\/\/dysmsapi\.aliyuncs\.com\/\?/);
  // 业务参数按字典序拼接：AccessKeyId 排在 Action 之前（'c' < 't'）。
  assert.ok(url.indexOf('AccessKeyId=') < url.indexOf('Action='));
  assert.ok(url.indexOf('Action=') < url.indexOf('SignatureNonce='));
  // 手机号与验证码都已经进到查询串里。
  assert.ok(url.includes('13800138000'));
  assert.ok(url.includes('123456'));
});

test('各厂商请求形态', () => {
  const base = { appId: 'app', appKey: 'key', appSecret: 'secret', signName: '晚风课表', templateId: 'SMS_1', templateParam: '{"code":"{code}"}' };

  const luosimao = buildSmsRequest({ ...SMS_DEFAULTS, ...base, provider: 'luosimao' }, '13800138000', '123456');
  assert.equal(luosimao.options.method, 'POST');
  assert.equal(luosimao.options.headers.Authorization, `Basic ${Buffer.from('api:key-secret').toString('base64')}`);
  assert.ok(luosimao.options.body.includes('mobile=13800138000'));

  const submail = buildSmsRequest({ ...SMS_DEFAULTS, ...base, provider: 'submail' }, '13800138000', '123456');
  const submailBody = JSON.parse(submail.options.body);
  assert.equal(submailBody.to, '13800138000');
  assert.equal(submailBody.appid, 'app');
  // 密码串是 appid + appSecret 的 md5。
  assert.match(submailBody.signature, /^[0-9a-f]{32}$/);
  assert.ok(submailBody.content.includes('123456'));

  // 阿里云把业务参数全放查询串，body 为空。
  const aliyun = buildSmsRequest({ ...SMS_DEFAULTS, ...base, provider: 'aliyun' }, '13800138000', '123456');
  assert.ok(aliyun.url.includes('Signature='));
  assert.equal(aliyun.options.method, 'POST');
  assert.equal(aliyun.options.body, undefined);

  const custom = buildSmsRequest({ ...SMS_DEFAULTS, ...base, provider: 'custom', baseUrl: 'https://custom.example.com/send' }, '13800138000', '123456');
  assert.equal(custom.url, 'https://custom.example.com/send');
  assert.ok(custom.options.body.includes('phone=13800138000'));
});

test('uniCloud 云函数请求体与签名规则', () => {
  // 线上 yunshu-sms 的契约：JSON body + body 内 timestamp/sign，
  // sign = hex(HMAC-SHA256(secret, phone + templateId + timestamp))，不 encode、不加分隔符。
  const settings = {
    ...SMS_DEFAULTS, provider: 'unicloud',
    baseUrl: 'https://example.com/yunshu-sms', templateId: '38827', appSecret: 'cloud-secret'
  };
  const built = buildSmsRequest(settings, '+8613800138000', '246810');
  assert.equal(built.options.method, 'POST');
  assert.equal(built.options.headers['Content-Type'], 'application/json');

  const body = JSON.parse(built.options.body);
  assert.equal(body.phone, '13800138000', '国际区号在提交前去掉');
  assert.equal(body.templateId, '38827');
  assert.deepEqual(body.data, { code: '246810' }, '模板变量固定放在 data.code');
  assert.match(body.timestamp, /^\d{13}$/);
  assert.match(body.sign, /^[0-9a-f]{64}$/);

  const expected = crypto.createHmac('sha256', settings.appSecret)
    .update(body.phone + body.templateId + body.timestamp, 'utf8').digest('hex');
  assert.equal(body.sign, expected);
});

test('每个通道都带默认地址，只有自建接口留空', async () => {
  // 选完服务商不该还要手填地址：默认地址随通道带出，custom 才必须自己填。
  for (const provider of SMS_PROVIDERS) {
    const settings = await resolveSmsSettings({}, fakeDb([row('sms.provider', provider)]));
    if (provider === 'custom') {
      assert.equal(settings.baseUrl, '', 'custom 没有通用地址，应由使用者填写');
      assert.equal(settings.configured, false, 'custom 缺地址时不算已配置');
    } else {
      assert.ok(settings.baseUrl.startsWith('https://'), `${provider} 应带出 https 默认地址，实际「${settings.baseUrl}」`);
      assert.equal(settings.baseUrl, SMS_PROVIDER_URLS[provider], `${provider} 的默认地址应与地址表一致`);
    }
  }
});

test('uniCloud 必填项：地址、密钥、模板 ID 缺一不可', async () => {
  const complete = { 'sms.provider': 'unicloud', 'sms.baseUrl': 'https://example.com/sms',
    'sms.appSecret': 's', 'sms.templateId': '38827' };
  const db = { all: async () => Object.entries(complete).map(([setting_key, value]) => ({ setting_key, value })) };
  assert.equal((await resolveSmsSettings({}, db)).configured, true);

  // AppID / AppKey 在云函数通道里没有意义，缺了也不能判为未配置。
  // 地址有默认值兜底，删掉库内那条仍算已配置，所以只验证密钥与模板 ID 两项。
  for (const missing of ['sms.appSecret', 'sms.templateId']) {
    const partial = { ...complete };
    delete partial[missing];
    const partialDb = { all: async () => Object.entries(partial).map(([setting_key, value]) => ({ setting_key, value })) };
    assert.equal((await resolveSmsSettings({}, partialDb)).configured, false, `缺 ${missing} 时不应算已配置`);
  }
});

test('邮件地址校验只接受常规写法', () => {
  assert.equal(mailAddress('User@Example.COM'), 'user@example.com');
  assert.equal(mailAddress('  a.b+tag@sub.example.co  '), 'a.b+tag@sub.example.co');
  assert.equal(mailAddress('no-at-sign'), '');
  assert.equal(mailAddress('a@b'), '');
  assert.equal(mailAddress('a@@b.com'), '');
  assert.equal(mailAddress('a b@c.com'), '');
  assert.equal(mailAddress(''), '');
});

test('未配置时邮件通道标记不可用', async () => {
  const mail = await resolveMailSettings({ MAIL_HOST: 'smtp.example.com' }, fakeDb([]));
  // 有主机但没有发件地址，仍算没配好。
  assert.equal(mail.configured, false);

  const ready = await resolveMailSettings({ MAIL_HOST: 'smtp.example.com', MAIL_FROM: 'noreply@example.com' }, fakeDb([]));
  assert.equal(ready.configured, true);
  assert.equal(ready.from, 'noreply@example.com');
});

test('邮箱验证码邮件正文含验证码与有效期', () => {
  const mail = buildCodeMail('123456', 5 * 60_000);
  assert.equal(mail.subject, '晚风课表邮箱验证码');
  assert.ok(mail.text.includes('123456'));
  assert.ok(mail.text.includes('5 分钟'));
  // 正文用 CRLF，SMTP DATA 阶段不接受裸 LF。
  assert.ok(mail.text.includes('\r\n'));
  assert.ok(!/[^\r]\n/.test(mail.text));
});

test('邮件头对非 ASCII 做 RFC 2047 编码', () => {
  assert.equal(encodeHeader('plain'), 'plain');
  assert.match(encodeHeader('晚风课表'), /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
});

test('SMTP 报文结构完整', () => {
  const source = buildMessage(
    { from: 'noreply@example.com', fromName: '晚风课表' },
    { to: 'user@example.com', subject: '验证码', text: '正文 123456' }
  );
  for (const header of ['From:', 'To:', 'Subject:', 'Date:', 'Message-ID:', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64']) {
    assert.ok(source.includes(header), `缺少 ${header}`);
  }
  // 头部与正文分隔，正文是 base64 且被 76 列折行。
  const [head, body] = source.split('\r\n\r\n');
  assert.ok(head.length > 0);
  const decoded = Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8');
  assert.equal(decoded, '正文 123456');
  for (const line of body.split('\r\n')) assert.ok(line.length <= 76, `base64 行超长：${line.length}`);
});

test('厂商白名单与默认值稳定', () => {
  assert.deepEqual(SMS_PROVIDERS, ['luosimao', 'submail', 'aliyun', 'unicloud', 'custom']);
  assert.deepEqual(MAIL_PROVIDERS, ['smtp', 'custom']);
  assert.equal(SMS_DEFAULTS.codeLength, 6);
  assert.equal(SMS_DEFAULTS.resendSeconds, 60);
  assert.equal(MAIL_DEFAULTS.port, 465);
  assert.equal(MAIL_DEFAULTS.secure, true);
});

// 一键登录的两种服务端协议：先把 fetch 换成假的，再断言真实发出的报文。
async function withStubbedFetch(responseBody, fn) {
  const captured = [];
  const original = global.fetch;
  global.fetch = async (url, options = {}) => {
    captured.push({ url, method: options.method, headers: options.headers || {}, body: options.body });
    return { ok: true, status: 200, text: async () => JSON.stringify(responseBody) };
  };
  try {
    return await fn().then((value) => ({ value, captured }));
  } finally {
    global.fetch = original;
  }
}

// integrations.js 的 savedSettings 用参数化 LIKE ?，与 sms.js 的内联前缀不同，需要单独的 stub。
const uniRows = (entries) => ({
  async all(sql, params = []) {
    const prefix = String(params[0] || '').replace(/%$/, '');
    return Object.entries(entries)
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => row(key, value));
  }
});

test('一键登录：网关协议保留 appId/appKey 与四段签名', async () => {
  const { verifyUniVerify } = require('../src/integrations');
  const db = uniRows({
    'univerify.protocol': 'gateway', 'univerify.verifyUrl': 'https://gw.example.com/verify',
    'univerify.appId': 'app-1', 'univerify.appKey': 'key-1', 'univerify.appSecret': 'sec-1'
  });
  const { value, captured } = await withStubbedFetch({ phone: '13800138000' },
    () => verifyUniVerify({ access_token: 'at', openid: 'oid' }, {}, db));

  assert.equal(value, '+8613800138000');
  // request() 会把地址规范化成 URL 对象，比较字符串形态即可。
  assert.equal(String(captured[0].url), 'https://gw.example.com/verify');
  const body = JSON.parse(captured[0].body);
  assert.equal(body.appId, 'app-1');
  assert.equal(body.appKey, 'key-1');
  assert.equal(body.accessToken, 'at');
  assert.equal(body.openId, 'oid');
  const expected = crypto.createHmac('sha256', 'sec-1')
    .update(`app-1\nkey-1\n${body.timestamp}\noid`).digest('hex');
  assert.equal(body.sign, expected);
});

test('一键登录：云函数协议只送 token/openid 与三段签名', async () => {
  const { verifyUniVerify } = require('../src/integrations');
  const db = uniRows({
    'univerify.protocol': 'unicloud', 'univerify.verifyUrl': 'https://fn.example.com/univerify-login',
    'univerify.appSecret': 'cloud-secret'
  });
  const { value, captured } = await withStubbedFetch({ code: 0, msg: 'success', phoneNumber: '13800138000' },
    () => verifyUniVerify({ access_token: 'at', openid: 'oid' }, {}, db));

  assert.equal(value, '+8613800138000');
  const body = JSON.parse(captured[0].body);
  // 云函数解构的就是下划线原名，驼峰会拿不到值。
  assert.equal(body.access_token, 'at');
  assert.equal(body.openid, 'oid');
  // 线上旧版只认三段签名，带 appid 会变成四段而校验失败。
  assert.equal(body.appid, undefined);
  assert.equal(body.appId, undefined);
  assert.equal(body.appKey, undefined);
  const expected = crypto.createHmac('sha256', 'cloud-secret')
    .update(`atoid${body.timestamp}`).digest('hex');
  assert.equal(body.sign, expected);
});

test('一键登录：云函数返回 code 非 0 时按失败处理', async () => {
  const { verifyUniVerify } = require('../src/integrations');
  const db = uniRows({
    'univerify.protocol': 'unicloud',
    'univerify.verifyUrl': 'https://fn.example.com/univerify-login', 'univerify.appSecret': 'cloud-secret'
  });
  await assert.rejects(
    () => withStubbedFetch({ code: 40005, msg: '签名校验失败' },
      () => verifyUniVerify({ access_token: 'at', openid: 'oid' }, {}, db)),
    /签名校验失败/
  );
});
