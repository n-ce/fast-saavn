// Cloudflare Worker + D1 API for JSYTM (fast-saavn)
// Serves both:
//   GET  /api?id=<ytId>           -> single track (ATV direct or OMV->ATV via omv_map)
//   GET  /api?albumid=<MPREb_...> -> full album + tracks in 1 D1 query
//   GET  /api/refresh?id=<ytId>   -> re-resolve stale Saavn mediaStem via Vercel bom1
//   POST /api/ingest              -> delta batch ingest from weekly GH Action
//
// Zero external dependencies. Compatible with Bun testing & Cloudflare Workers.

import {
  fetchAlbum,
  fetchPlaylist,
  type RawTrack,
} from "../scripts/innertube";

interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  run(): Promise<{ success: boolean }>;
}

interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<T[]>;
}

export interface Env {
  DB: D1Database;
  SAAVN_MAP_URL: string; // e.g. https://fast-saavn-one.vercel.app
  FAST_SAAVN_SECRET?: string; // shared secret header with Vercel bom1
  INGEST_SECRET?: string; // shared secret for weekly GH Action POST /api/ingest
  ALLOWED_ORIGIN?: string;
}

interface AlbumRow {
  id: string;
  olak_id: string | null;
  name: string;
  author: string;
  author_id: string | null;
  year: string | null;
  release_date: string | null;
  img: string | null;
  saavn_album_id: string | null;
  lang: string | null;
  label: string | null;
  explicit: number;
  saavn_img: string | null;
  saavn_checked_at: number | null;
}

interface SongRow {
  id: string;
  album_id: string | null;
  pos: number | null;
  title: string;
  author: string | null;
  author_id: string | null;
  duration: number | null;
  saavn_id: string | null;
  media_stem: string | null;
  flags: number;
}

interface VercelMapResponse {
  a: string;
  d?: string;
  l?: string;
  lb?: string;
  x?: 1;
  i?: string;
  t: Record<string, [string, string, number] | [string, string, number, number]>;
}

const CACHE_CONTROL = "public, s-maxage=2592000, stale-while-revalidate=86400";

function corsHeaders(env: Env): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "https://ytify.pp.ua",
    "Access-Control-Allow-Headers": "Content-Type, X-Ingest-Key",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  };
}

function json(
  env: Env,
  body: unknown,
  status = 200,
  cacheControl?: string,
): Response {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...corsHeaders(env),
  };
  if (cacheControl) headers["Cache-Control"] = cacheControl;
  return new Response(JSON.stringify(body), { status, headers });
}

function formatTrack(song: SongRow, album?: AlbumRow | null) {
  const out: Record<string, unknown> = {
    i: song.id,
    n: song.title,
  };
  if (song.author && song.author !== album?.author) out.au = song.author;
  if (song.author_id && song.author_id !== album?.author_id) out.ai = song.author_id;
  if (song.duration) out.d = song.duration;
  if (song.album_id && !album) out.al = song.album_id;
  if (song.saavn_id && song.media_stem) {
    out.s =
      song.flags > 0
        ? [song.saavn_id, song.media_stem, song.duration || 0, song.flags]
        : [song.saavn_id, song.media_stem, song.duration || 0];
  }
  return out;
}

function formatAlbumPayload(album: AlbumRow, songs: SongRow[]) {
  const out: Record<string, unknown> = {
    id: album.id,
    n: album.name,
    au: album.author,
    t: songs.map((s) => formatTrack(s, album)),
  };
  if (album.author_id) out.ai = album.author_id;
  if (album.release_date || album.year) out.d = album.release_date || album.year;
  if (album.img) out.im = album.img;
  if (album.saavn_album_id) out.sa = album.saavn_album_id;
  if (album.lang) out.l = album.lang;
  if (album.label) out.lb = album.label;
  if (album.explicit) out.x = 1;
  if (album.saavn_img) out.si = album.saavn_img;
  return out;
}

/**
 * Calls Vercel bom1 POST /api/map once for an unmapped album and persists results into D1.
 * Sets saavn_checked_at even on 404 so missing albums (e.g. In Rainbows, L'Absence)
 * don't re-hit Vercel on every playback.
 */
async function ensureAlbumSaavnMapped(
  env: Env,
  album: AlbumRow,
  songs: SongRow[],
): Promise<{ album: AlbumRow; songs: SongRow[] }> {
  if (album.saavn_checked_at !== null || songs.length === 0) {
    return { album, songs };
  }

  const baseUrl = env.SAAVN_MAP_URL.replace(/\/+$/, "");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (env.FAST_SAAVN_SECRET) {
    headers["X-Fast-Saavn-Key"] = env.FAST_SAAVN_SECRET;
  }

  const res = await fetch(`${baseUrl}/api/map`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: album.name,
      author: album.author,
      year: album.year || undefined,
      tracks: songs.map((s) => [s.id, s.title, s.duration || 0]),
    }),
  });

  const now = Math.floor(Date.now() / 1000);

  if (res.status === 404) {
    await env.DB.prepare(
      "UPDATE albums SET saavn_checked_at = ? WHERE id = ?",
    )
      .bind(now, album.id)
      .run();
    return { album: { ...album, saavn_checked_at: now }, songs };
  }

  if (!res.ok) {
    // Transient failure: do NOT mark saavn_checked_at so future requests retry
    return { album, songs };
  }

  const mapped = (await res.json()) as VercelMapResponse;
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `UPDATE albums
       SET saavn_album_id = ?, release_date = COALESCE(?, release_date),
           lang = ?, label = ?, explicit = ?, saavn_img = ?, saavn_checked_at = ?
       WHERE id = ?`,
    ).bind(
      mapped.a,
      mapped.d || null,
      mapped.l || null,
      mapped.lb || null,
      mapped.x ? 1 : 0,
      mapped.i || null,
      now,
      album.id,
    ),
  ];

  const updatedSongs = songs.map((s) => {
    const tuple = mapped.t?.[s.id];
    if (!tuple) return s;
    const [saavnId, mediaStem, dur, flags = 0] = tuple;
    stmts.push(
      env.DB.prepare(
        `UPDATE songs
         SET saavn_id = ?, media_stem = ?, duration = COALESCE(NULLIF(duration, 0), ?), flags = ?
         WHERE id = ?`,
      ).bind(saavnId, mediaStem, dur, flags, s.id),
    );
    return {
      ...s,
      saavn_id: saavnId,
      media_stem: mediaStem,
      duration: s.duration || dur,
      flags,
    };
  });

  await env.DB.batch(stmts);

  return {
    album: {
      ...album,
      saavn_album_id: mapped.a,
      release_date: mapped.d || album.release_date,
      lang: mapped.l || null,
      label: mapped.lb || null,
      explicit: mapped.x ? 1 : 0,
      saavn_img: mapped.i || null,
      saavn_checked_at: now,
    },
    songs: updatedSongs,
  };
}

async function ingestAlbumOnMiss(
  env: Env,
  albumId: string,
): Promise<{ album: AlbumRow; songs: SongRow[] } | null> {
  if (!albumId.startsWith("MPREb_")) return null;

  const fetched = await fetchAlbum(albumId);
  if (!fetched) return null;

  let atvTracks: RawTrack[] = fetched.contentTracks;
  if (fetched.olakId) {
    try {
      const pl = await fetchPlaylist(fetched.olakId);
      if (pl.tracks.length > 0) atvTracks = pl.tracks;
    } catch {
      // Fallback to album.contents if OLAK playlist fetch fails
    }
  }

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT OR IGNORE INTO albums (id, olak_id, name, author, author_id, year, img)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      fetched.id,
      fetched.olakId || null,
      fetched.name,
      fetched.author || "",
      fetched.authorId || null,
      fetched.year || null,
      fetched.img || null,
    ),
  ];

  const songs: SongRow[] = [];
  atvTracks.forEach((t, pos) => {
    const author = t.author || fetched.author || null;
    const authorId = t.authorId || fetched.authorId || null;
    stmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO songs (id, album_id, pos, title, author, author_id, duration)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        t.id,
        fetched.id,
        pos,
        t.title,
        author,
        authorId,
        t.durationSec ?? null,
      ),
    );
    songs.push({
      id: t.id,
      album_id: fetched.id,
      pos,
      title: t.title,
      author,
      author_id: authorId,
      duration: t.durationSec ?? null,
      saavn_id: null,
      media_stem: null,
      flags: 0,
    });
  });

  // Store deterministic OMV -> (album_id, pos) bridges discovered during fetch
  const pairLen = Math.min(fetched.contentTracks.length, atvTracks.length);
  for (let i = 0; i < pairLen; i++) {
    const raw = fetched.contentTracks[i];
    const atv = atvTracks[i];
    if (raw.id !== atv.id) {
      stmts.push(
        env.DB.prepare(
          "INSERT OR IGNORE INTO omv_map (omv_id, album_id, pos) VALUES (?, ?, ?)",
        ).bind(raw.id, fetched.id, i),
      );
    }
  }

  await env.DB.batch(stmts);

  return {
    album: {
      id: fetched.id,
      olak_id: fetched.olakId || null,
      name: fetched.name,
      author: fetched.author || "",
      author_id: fetched.authorId || null,
      year: fetched.year || null,
      release_date: null,
      img: fetched.img || null,
      saavn_album_id: null,
      lang: null,
      label: null,
      explicit: 0,
      saavn_img: null,
      saavn_checked_at: null,
    },
    songs,
  };
}

async function handleAlbumLookup(env: Env, albumId: string): Promise<Response> {
  let album = await env.DB.prepare("SELECT * FROM albums WHERE id = ? OR olak_id = ?")
    .bind(albumId, albumId)
    .first<AlbumRow>();

  let songs: SongRow[];
  if (!album) {
    const created = await ingestAlbumOnMiss(env, albumId);
    if (!created) {
      return json(env, { error: "Album not found" }, 404);
    }
    album = created.album;
    songs = created.songs;
  } else {
    const songsRes = await env.DB.prepare(
      "SELECT * FROM songs WHERE album_id = ? ORDER BY pos ASC",
    )
      .bind(album.id)
      .all<SongRow>();
    songs = songsRes.results || [];
  }

  const { album: finalAlbum, songs: finalSongs } = await ensureAlbumSaavnMapped(
    env,
    album,
    songs,
  );

  return json(env, formatAlbumPayload(finalAlbum, finalSongs), 200, CACHE_CONTROL);
}

async function handleTrackLookup(env: Env, ytId: string): Promise<Response> {
  let song = await env.DB.prepare("SELECT * FROM songs WHERE id = ?")
    .bind(ytId)
    .first<SongRow>();
  let bridgedFromOmv = false;

  // Fallback: check if ytId is an OMV mapped to an (album_id, pos) ATV slot
  if (!song) {
    const omv = await env.DB.prepare(
      "SELECT album_id, pos FROM omv_map WHERE omv_id = ?",
    )
      .bind(ytId)
      .first<{ album_id: string; pos: number }>();
    if (omv) {
      song = await env.DB.prepare(
        "SELECT * FROM songs WHERE album_id = ? AND pos = ?",
      )
        .bind(omv.album_id, omv.pos)
        .first<SongRow>();
      bridgedFromOmv = Boolean(song);
    }
  }

  if (!song) {
    return json(env, { error: "Track not found" }, 404);
  }

  let album: AlbumRow | null = null;
  if (song.album_id) {
    album = await env.DB.prepare("SELECT * FROM albums WHERE id = ?")
      .bind(song.album_id)
      .first<AlbumRow>();

    // Lazy-map the whole album once on first hit (not just this 1 song)
    if (album && album.saavn_checked_at === null) {
      const songsRes = await env.DB.prepare(
        "SELECT * FROM songs WHERE album_id = ? ORDER BY pos ASC",
      )
        .bind(album.id)
        .all<SongRow>();
      const mapped = await ensureAlbumSaavnMapped(
        env,
        album,
        songsRes.results || [],
      );
      album = mapped.album;
      song = mapped.songs.find((s) => s.id === song!.id) || song;
    }
  }

  const payload: Record<string, unknown> = {
    ...formatTrack(song, null),
  };
  if (album) {
    payload.au = song.author || album.author;
    payload.ai = song.author_id || album.author_id || undefined;
    payload.an = album.name;
    payload.rd = album.release_date || album.year || undefined;
    if (album.img) payload.im = album.img;
    if (album.saavn_img) payload.si = album.saavn_img;
  }
  if (bridgedFromOmv) payload.omv = ytId;

  return json(env, payload, 200, CACHE_CONTROL);
}

async function handleRefresh(env: Env, ytId: string): Promise<Response> {
  const song = await env.DB.prepare("SELECT id, saavn_id FROM songs WHERE id = ?")
    .bind(ytId)
    .first<{ id: string; saavn_id: string | null }>();

  if (!song?.saavn_id) {
    return json(env, { error: "No mapped Saavn ID for track" }, 404);
  }

  const baseUrl = env.SAAVN_MAP_URL.replace(/\/+$/, "");
  const headers: Record<string, string> = {};
  if (env.FAST_SAAVN_SECRET) {
    headers["X-Fast-Saavn-Key"] = env.FAST_SAAVN_SECRET;
  }

  const res = await fetch(
    `${baseUrl}/api/refresh?sid=${encodeURIComponent(song.saavn_id)}`,
    { headers },
  );
  if (!res.ok) {
    return json(env, { s: null }, res.status);
  }

  const data = (await res.json()) as { id: string; m: string };
  if (data.m) {
    await env.DB.prepare("UPDATE songs SET media_stem = ? WHERE id = ?")
      .bind(data.m, song.id)
      .run();
  }

  return json(env, { i: song.id, m: data.m }, 200, "public, s-maxage=86400");
}

interface IngestPayload {
  albums?: Array<{
    id: string;
    olak_id?: string;
    name: string;
    author: string;
    author_id?: string;
    year?: string;
    img?: string;
  }>;
  songs?: Array<{
    id: string;
    album_id?: string;
    pos?: number;
    title: string;
    author?: string;
    author_id?: string;
    duration?: number;
  }>;
  omv_map?: Array<[string, string, number]>; // [omv_id, album_id, pos]
}

async function handleIngest(env: Env, request: Request): Promise<Response> {
  if (env.INGEST_SECRET) {
    if (request.headers.get("x-ingest-key") !== env.INGEST_SECRET) {
      return json(env, { error: "Unauthorized" }, 403);
    }
  }

  let body: IngestPayload;
  try {
    body = (await request.json()) as IngestPayload;
  } catch {
    return json(env, { error: "Invalid JSON body" }, 400);
  }

  const stmts: D1PreparedStatement[] = [];

  for (const a of body.albums || []) {
    if (!a.id || !a.name) continue;
    stmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO albums (id, olak_id, name, author, author_id, year, img)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        a.id,
        a.olak_id || null,
        a.name,
        a.author || "",
        a.author_id || null,
        a.year || null,
        a.img || null,
      ),
    );
  }

  for (const s of body.songs || []) {
    if (!s.id || !s.title) continue;
    stmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO songs (id, album_id, pos, title, author, author_id, duration)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        s.id,
        s.album_id || null,
        s.pos ?? null,
        s.title,
        s.author || null,
        s.author_id || null,
        s.duration ?? null,
      ),
    );
  }

  for (const [omvId, albumId, pos] of body.omv_map || []) {
    if (!omvId || !albumId) continue;
    stmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO omv_map (omv_id, album_id, pos) VALUES (?, ?, ?)`,
      ).bind(omvId, albumId, pos),
    );
  }

  if (stmts.length > 0) {
    await env.DB.batch(stmts);
  }

  return json(env, { ok: true, queued: stmts.length });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(env) });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      if (path === "/health" || path === "/api/health") {
        return json(env, { ok: true });
      }

      if (path === "/api/ingest" || path === "/ingest") {
        if (request.method !== "POST") {
          return json(env, { error: "Method not allowed" }, 405);
        }
        return await handleIngest(env, request);
      }

      if (path === "/api/refresh" || path === "/refresh") {
        const id = url.searchParams.get("id")?.trim();
        if (!id) return json(env, { error: "Missing id parameter" }, 400);
        return await handleRefresh(env, id);
      }

      const albumId = url.searchParams.get("albumid")?.trim();
      if (albumId) {
        return await handleAlbumLookup(env, albumId);
      }

      const id = url.searchParams.get("id")?.trim();
      if (id) {
        return await handleTrackLookup(env, id);
      }

      return json(
        env,
        { error: "Provide ?id=<ytId> or ?albumid=<MPREb_...>" },
        400,
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Internal error";
      console.error("[fast-saavn cf]", message);
      return json(env, { error: message }, 500);
    }
  },
};
