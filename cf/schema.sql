-- Cloudflare D1 schema for JSYTM (fast-saavn CF API)
-- Single source of truth for both ?id=<ytId> and ?albumid=<MPREb_...> lookups.

CREATE TABLE IF NOT EXISTS albums (
  id              TEXT PRIMARY KEY,          -- canonical MPREb_...
  olak_id         TEXT UNIQUE,               -- OLAK5uy_... playlistId (if known)
  name            TEXT NOT NULL,
  author          TEXT NOT NULL,
  author_id       TEXT,
  year            TEXT,
  release_date    TEXT,
  img             TEXT,                      -- YT square thumbnail path
  saavn_album_id  TEXT,
  lang            TEXT,
  label           TEXT,
  explicit        INTEGER DEFAULT 0,
  saavn_img       TEXT,
  saavn_checked_at INTEGER                   -- unix seconds; NULL = never checked Vercel
);

CREATE TABLE IF NOT EXISTS songs (
  id              TEXT PRIMARY KEY,          -- 11-char YT ATV videoId
  album_id        TEXT,                      -- MPREb_...
  pos             INTEGER,                   -- track index in album (0-based)
  title           TEXT NOT NULL,
  author          TEXT,
  author_id       TEXT,
  duration        INTEGER,                   -- seconds
  saavn_id        TEXT,                      -- JioSaavn song ID (populated on first album map)
  media_stem      TEXT,                      -- aac.saavncdn.com/<stem>_<br>.mp4
  flags           INTEGER DEFAULT 0          -- bitmask: 1=320k, 2=exp-diff, 4=dolby, 8=lyrics
);

-- Secondary index so GET /api?albumid=MPREb_... fetches all tracks in 1 query
CREATE INDEX IF NOT EXISTS idx_songs_album ON songs (album_id, pos);

-- Reverse bridge: RDCLAK5uy_ / YT OMV videoId -> (album_id, pos) -> canonical ATV song
CREATE TABLE IF NOT EXISTS omv_map (
  omv_id          TEXT PRIMARY KEY,          -- 11-char YT OMV videoId
  album_id        TEXT NOT NULL,             -- MPREb_...
  pos             INTEGER NOT NULL           -- matching ATV position in album
);
