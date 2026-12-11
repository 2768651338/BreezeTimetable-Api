const crypto = require('node:crypto');

const secretKeys = new Set([
  'ai.apiKey', 'mail.password', 'sms.appSecret', 'univerify.appSecret', 'push.masterSecret'
]);
const prefix = 'breeze-secret:v1:';

function encryptionKey(env) {
  const value = env.SETTINGS_ENCRYPTION_KEY;
  if (!value) return null;
  if (!/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error('SETTINGS_ENCRYPTION_KEY 必须是 32 字节密钥的十六进制表示');
  }
  return Buffer.from(value, 'hex');
}

function encodeSetting(env, name, value) {
  if (!secretKeys.has(name) || !value) return value;
  const key = encryptionKey(env);
  if (!key) return value;
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(name));
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return prefix + Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url');
}

function decodeSetting(env, name, value) {
  if (!secretKeys.has(name) || !value?.startsWith(prefix)) return value;
  const key = encryptionKey(env);
  if (!key) throw new Error('读取已加密凭据需要 SETTINGS_ENCRYPTION_KEY');
  const data = Buffer.from(value.slice(prefix.length), 'base64url');
  if (data.length <= 28) throw new Error('集成凭据密文格式无效');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(0, 12), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(name));
  decipher.setAuthTag(data.subarray(12, 28));
  try {
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
  } catch (cause) {
    throw new Error('无法解密集成凭据，请核对 SETTINGS_ENCRYPTION_KEY 与数据库备份是否匹配', { cause });
  }
}

function decodeSettings(env, rows) {
  return Object.fromEntries(rows.map(({ setting_key, value }) => [setting_key, decodeSetting(env, setting_key, value)]));
}

async function migrateSettingSecrets(db, env) {
  const configured = encryptionKey(env);
  const names = [...secretKeys];
  await db.transaction(async (tx) => {
    const rows = await tx.all(`SELECT setting_key, value FROM app_settings WHERE setting_key IN (${names.map(() => '?').join(', ')}) FOR UPDATE`, names);
    for (const { setting_key: name, value } of rows) {
      if (!value) continue;
      if (value.startsWith(prefix)) {
        decodeSetting(env, name, value);
      } else if (configured) {
        await tx.run('UPDATE app_settings SET value = ? WHERE setting_key = ?', [encodeSetting(env, name, value), name]);
      }
    }
  });
}

module.exports = { encodeSetting, decodeSettings, migrateSettingSecrets };
