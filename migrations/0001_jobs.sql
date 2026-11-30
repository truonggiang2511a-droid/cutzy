-- Hàng chờ dựng video (nguồn sự thật duy nhất). Máy dựng trên VPS hỏi lấy việc qua /api/runner/claim.
CREATE TABLE IF NOT EXISTS jobs (
  id          TEXT PRIMARY KEY,
  uid         TEXT NOT NULL,              -- mã thiết bị (bản thử) → sau đổi sang tài khoản Google
  status      TEXT NOT NULL,              -- uploading | queued | running | done | error
  priority    INTEGER NOT NULL DEFAULT 0, -- gói trả phí = 10 (lấy việc trước)
  src_key     TEXT,                       -- R2: src/<id>/<tên>
  src_name    TEXT,
  src_size    INTEGER,
  upload_id   TEXT,                       -- R2 multipart đang tải
  drive_url   TEXT,                       -- link Google Drive đã chia sẻ (máy dựng tự tải)
  industry    TEXT DEFAULT '',
  style       TEXT DEFAULT '',
  format      TEXT DEFAULT '9:16',
  created     INTEGER NOT NULL,
  updated     INTEGER NOT NULL,
  queued_at   INTEGER,
  lease_until INTEGER DEFAULT 0,          -- máy dựng giữ việc tới lúc này; quá hạn = trả về hàng chờ
  attempts    INTEGER NOT NULL DEFAULT 0, -- tối đa 3 lần
  worker      TEXT,
  step        TEXT,
  pct         INTEGER DEFAULT 0,
  out_key     TEXT,
  out_size    INTEGER,
  out_upload  TEXT,
  duration    REAL,
  qc          INTEGER,
  cut_sec     REAL,
  error       TEXT
);
CREATE INDEX IF NOT EXISTS jobs_queue ON jobs (status, priority DESC, queued_at);
CREATE INDEX IF NOT EXISTS jobs_uid ON jobs (uid, created DESC);

-- máy dựng đang chạy (để giao diện báo "đang bật" và Giang xem tải)
CREATE TABLE IF NOT EXISTS runners (
  id    TEXT PRIMARY KEY,
  seen  INTEGER NOT NULL,
  slots INTEGER,
  busy  INTEGER,
  ver   TEXT
);
