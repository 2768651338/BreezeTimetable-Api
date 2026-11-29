'use strict';
const { createDatabase } = require('./db');
async function main() {
  const db = await createDatabase(process.env, { initialize: true, bootstrap: false });
  try {
    const row = await db.get('SELECT VERSION() AS version, @@version_comment AS comment');
    console.log('晚风课表数据表初始化完成，MySQL ' + row.version + ' (' + row.comment + ')');
  } finally { await db.close(); }
}
main().catch((error) => { console.error('数据库初始化失败：' + error.message); process.exitCode = 1; });
