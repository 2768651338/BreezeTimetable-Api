'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const children = [
  spawn(process.execPath, [path.join(root, 'src', 'server.js')], { cwd: root, env: process.env, stdio: 'inherit' }),
  spawn(process.execPath, [path.join(root, 'admin-web', 'node_modules', 'nuxt', 'bin', 'nuxt.mjs'), 'dev', '--host', process.env.ADMIN_HOST || '127.0.0.1'],
    { cwd: path.join(root, 'admin-web'), env: { ...process.env, ADMIN_PORT: process.env.ADMIN_PORT || '3000' }, stdio: 'inherit' })
];
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill('SIGTERM');
  setTimeout(() => process.exit(code), 500).unref();
}
for (const child of children) child.once('exit', (code) => { if (!stopping) stop(code || 1); });
process.once('SIGINT', () => stop());
process.once('SIGTERM', () => stop());
console.log('晚风课表 API: http://127.0.0.1:8080');
console.log('晚风课表管理后台: http://127.0.0.1:3000');
