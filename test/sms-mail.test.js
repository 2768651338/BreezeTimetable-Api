'use strict';

// 短信/邮箱通道的离线协议测试：不联网、不连库，只覆盖能在本机确定性验证的部分。
// 真实发信与验证码落库由 test/e2e.test.js 在 5.7.44 实例上跑。
const test = require('node:test');
const assert = require('node:assert/strict');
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
  assert.deepEqual(SMS_PROVIDERS, ['luosimao', 'submail', 'aliyun', 'custom']);
  assert.deepEqual(MAIL_PROVIDERS, ['smtp', 'custom']);
  assert.equal(SMS_DEFAULTS.codeLength, 6);
  assert.equal(SMS_DEFAULTS.resendSeconds, 60);
  assert.equal(MAIL_DEFAULTS.port, 465);
  assert.equal(MAIL_DEFAULTS.secure, true);
});
