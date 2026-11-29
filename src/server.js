'use strict';

const { createApp } = require('./app');

function setting(value, fallback, min, max, name) {
  const result = value === undefined || value === '' ? fallback : Number(value);
  if (!Number.isSafeInteger(result) || result < min || result > max) throw new Error(name + ' 配置无效');
  return result;
}

async function main() {
  const host = process.env.HOST || '127.0.0.1';
  const port = setting(process.env.PORT, 8080, 1, 65535, 'PORT');
  if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost' && process.env.NODE_ENV === 'production' && process.env.ALLOW_PUBLIC_BIND !== '1') {
    throw new Error('生产环境默认只允许回环监听；确认反向代理后如确需公网绑定，请显式设置 ALLOW_PUBLIC_BIND=1');
  }
  const server = await createApp();
  let stopping = false;
  const stop = async (signal, exitCode = 0) => {
    if (stopping) return;
    stopping = true;
    if (signal) console.log('收到 ' + signal + '，正在关闭 API');
    try { await server.shutdown(); process.exitCode = exitCode; }
    catch (error) { console.error('API 关闭失败：' + (error.code || error.name)); process.exitCode = 1; }
  };
  process.once('SIGINT', () => { void stop('SIGINT'); });
  process.once('SIGTERM', () => { void stop('SIGTERM'); });
  server.once('error', (error) => {
    console.error('API 监听失败：' + (error.code || error.name));
    void stop(null, 1);
  });
  server.listen(port, host, () => { console.log('晚风课表服务正在监听 http://' + host + ':' + port); });
  return server;
}

if (require.main === module) {
  main().catch((error) => {
    console.error('API 启动失败：' + error.message);
    process.exitCode = 1;
  });
}

module.exports = { main };
