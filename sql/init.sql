-- MySQL 5.7.44. Select the application database before importing this file.
CREATE TABLE IF NOT EXISTS users (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  password_hash VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
  phone VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NULL,
  disabled TINYINT UNSIGNED NOT NULL DEFAULT 0,
  created_at BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (id), UNIQUE KEY users_name (name), UNIQUE KEY users_phone (phone)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin ROW_FORMAT=DYNAMIC;
CREATE TABLE IF NOT EXISTS sessions (
  token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  uid INT UNSIGNED NOT NULL, expires_at BIGINT UNSIGNED NOT NULL, created_at BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (token_hash), KEY sessions_uid (uid), KEY sessions_expiry (expires_at),
  CONSTRAINT sessions_user_fk FOREIGN KEY (uid) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin ROW_FORMAT=DYNAMIC;
CREATE TABLE IF NOT EXISTS external_identities (
  issuer VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  subject VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  uid INT UNSIGNED NOT NULL, created_at BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (issuer, subject), UNIQUE KEY external_identity_user (uid, issuer),
  CONSTRAINT external_identity_user_fk FOREIGN KEY (uid) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin ROW_FORMAT=DYNAMIC;
CREATE TABLE IF NOT EXISTS campus_auth_requests (
  request_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  issuer VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  challenge CHAR(43) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  uid INT UNSIGNED NULL, session_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  expires_at BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (request_hash), KEY campus_auth_expiry (expires_at), KEY campus_auth_user (uid),
  CONSTRAINT campus_auth_user_fk FOREIGN KEY (uid) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin ROW_FORMAT=DYNAMIC;
CREATE TABLE IF NOT EXISTS sms_codes (
  phone VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  code_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  expires_at BIGINT UNSIGNED NOT NULL, attempts INT UNSIGNED NOT NULL DEFAULT 0, last_sent_at BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (phone), KEY sms_codes_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin ROW_FORMAT=DYNAMIC;
CREATE TABLE IF NOT EXISTS timetables (
  uid INT UNSIGNED NOT NULL, payload LONGTEXT NOT NULL, updated_at BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (uid), KEY timetable_admin_order (updated_at, uid),
  CONSTRAINT timetables_user_fk FOREIGN KEY (uid) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin ROW_FORMAT=DYNAMIC;
CREATE TABLE IF NOT EXISTS timetable_history (
  uid INT UNSIGNED NOT NULL, updated_at BIGINT UNSIGNED NOT NULL,
  payload LONGTEXT NOT NULL, expires_at BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (uid, updated_at), KEY timetable_history_expiry (expires_at),
  CONSTRAINT timetable_history_user_fk FOREIGN KEY (uid) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin ROW_FORMAT=DYNAMIC;
CREATE TABLE IF NOT EXISTS shares (
  code VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  uid INT UNSIGNED NULL, payload LONGTEXT NOT NULL, expires_at BIGINT UNSIGNED NOT NULL, created_at BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (code), KEY shares_expiry (expires_at), KEY shares_uid (uid), KEY shares_admin_order (created_at, code),
  CONSTRAINT shares_user_fk FOREIGN KEY (uid) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin ROW_FORMAT=DYNAMIC;
CREATE TABLE IF NOT EXISTS push_bindings (
  uid INT UNSIGNED NOT NULL,
  client_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  app_type VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  updated_at BIGINT UNSIGNED NOT NULL,
  session_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  PRIMARY KEY (client_id), KEY push_user_app (uid, app_type),
  UNIQUE KEY push_session_app (session_hash, app_type),
  CONSTRAINT push_session_fk FOREIGN KEY (session_hash) REFERENCES sessions(token_hash) ON DELETE CASCADE,
  CONSTRAINT push_user_fk FOREIGN KEY (uid) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin ROW_FORMAT=DYNAMIC;
CREATE TABLE IF NOT EXISTS admins (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  password_hash VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  must_change_password TINYINT(1) NOT NULL DEFAULT 0,
  role VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'owner',
  created_at BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (id), UNIQUE KEY admins_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin ROW_FORMAT=DYNAMIC;
CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  admin_id INT UNSIGNED NOT NULL, expires_at BIGINT UNSIGNED NOT NULL, created_at BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (token_hash), KEY admin_sessions_admin (admin_id), KEY admin_sessions_expiry (expires_at),
  CONSTRAINT admin_sessions_admin_fk FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin ROW_FORMAT=DYNAMIC;
CREATE TABLE IF NOT EXISTS app_settings (
  setting_key VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  value LONGTEXT NOT NULL, updated_at BIGINT UNSIGNED NOT NULL, PRIMARY KEY (setting_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin ROW_FORMAT=DYNAMIC;
-- 教务 AI 解析观测：只记录容量与结果指标，绝不存储课表原文或个人课表内容。
CREATE TABLE IF NOT EXISTS edu_ai_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, uid BIGINT UNSIGNED NOT NULL,
  created_at BIGINT UNSIGNED NOT NULL, input_bytes INT UNSIGNED NOT NULL,
  parts TINYINT UNSIGNED NOT NULL, courses SMALLINT UNSIGNED NOT NULL,
  notices SMALLINT UNSIGNED NOT NULL, outcome VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  duration_ms INT UNSIGNED NOT NULL, PRIMARY KEY (id),
  KEY edu_ai_log_uid_time (uid, created_at), KEY edu_ai_log_time (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin ROW_FORMAT=DYNAMIC;
CREATE TABLE IF NOT EXISTS edu_ai_jobs (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  uid INT UNSIGNED NOT NULL,
  request_id VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin NULL,
  request_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  created_at BIGINT UNSIGNED NOT NULL,
  lease_until BIGINT UNSIGNED NOT NULL,
  expires_at BIGINT UNSIGNED NOT NULL,
  result LONGTEXT NULL,
  error_status SMALLINT UNSIGNED NULL,
  error_message VARCHAR(512) NULL,
  error_code VARCHAR(64) NULL,
  PRIMARY KEY (id), UNIQUE KEY edu_ai_request (uid, request_id),
  KEY edu_ai_owner_recent (uid, created_at), KEY edu_ai_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin ROW_FORMAT=DYNAMIC;
-- 账号可选绑定的邮箱。独立成表而不是给 users 加列：users 已是
-- CREATE TABLE IF NOT EXISTS，给存量库补列不会生效，而 MySQL 5.7 没有
-- ADD COLUMN IF NOT EXISTS；新表靠重跑本文件就能建好，对存量数据零影响。
CREATE TABLE IF NOT EXISTS user_emails (
  uid INT UNSIGNED NOT NULL,
  email VARCHAR(320) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  verified TINYINT UNSIGNED NOT NULL DEFAULT 0,
  created_at BIGINT UNSIGNED NOT NULL, updated_at BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (uid), UNIQUE KEY user_emails_email (email),
  CONSTRAINT user_emails_user_fk FOREIGN KEY (uid) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin ROW_FORMAT=DYNAMIC;
CREATE TABLE IF NOT EXISTS email_codes (
  email VARCHAR(320) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  code_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  expires_at BIGINT UNSIGNED NOT NULL, attempts INT UNSIGNED NOT NULL DEFAULT 0,
  last_sent_at BIGINT UNSIGNED NOT NULL,
  -- 同一张表承载「绑定邮箱」与「邮箱登录/注册」两种验证码，用途必须分开，
  -- 否则一个登录码可以被当成绑定码用掉（或反过来）。
  purpose VARCHAR(8) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'bind',
  PRIMARY KEY (email), KEY email_codes_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin ROW_FORMAT=DYNAMIC;
