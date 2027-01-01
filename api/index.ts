import { createDecipheriv } from "node:crypto";
import {
  buildLeanAlbumResponse,
  extractMediaStem,
  normalizeTrackInput,
  scoreAlbumCandidate,
  type MapAlbumRequest,
  type SaavnAlbumCandidate,
  type SaavnAlbumDetails,
  type SaavnArtistRef,
  type SaavnSongRaw,
} from "./matcher";

const SAAVN_API = "https://www.jiosaavn.com/api.php";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const MIN_ALBUM_SCORE = 0.72;
const ALBUM_CACHE_CONTROL = "public, s-maxage=2592000, stale-while-revalidate=86400";

function decryptMediaUrl(encryptedMediaUrl: string): string {
  if (!encryptedMediaUrl) return "";
  try {
    const key = Buffer.from("38346591", "utf8");
    const decipher = createDecipheriv("des-ecb", key, null);
    let decrypted = decipher.update(encryptedMediaUrl, "base64", "utf8");
    decrypted += decipher.final("utf8");
    return decrypted.trim().replace("http:", "https:");
  } catch {
    return "";
  }
}

async function saavnFetch<T>(params: Record<string, string>): Promise<T> {
  const url = new URL(SAAVN_API);
  for (const [k, v] of Object.entries({
    _format: "json",
    _marker: "0",
    api_version: "4",
    ctx: "web6dot0",
    ...params,
  })) {
    url.searchParams.set(k, v);
  }
  const res = await fetch(url.toString(), {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`JioSaavn API returned ${res.status}`);
  }
  return (await res.json()) as T;
}

function isAuthorized(request: Request): boolean {
  const secret = process.env.FAST_SAAVN_SECRET;
  if (!secret) return true; // Open in dev/unconfigured mode
  return request.headers.get("x-fast-saavn-key") === secret;
}

function jsonResponse(
  body: unknown,
  status = 200,
  cacheControl?: string,
): Response {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (cacheControl) headers["Cache-Control"] = cacheControl;
  return new Response(JSON.stringify(body), { status, headers });
}

function parseDurationToSeconds(durationStr: string): number | null {
  if (!durationStr) return null;
  if (/^\d+$/.test(durationStr.trim())) return Number(durationStr.trim());
  const parts = durationStr.split(":").map(Number);
  if (parts.some(isNaN)) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

// --- POST /api/map: Deterministic album-level JioSaavn matching ---

async function handleAlbumMap(request: Request): Promise<Response> {
  if (!isAuthorized(request)) {
    return jsonResponse({ error: "Unauthorized" }, 403);
  }

  let body: MapAlbumRequest;
  try {
    body = (await request.json()) as MapAlbumRequest;
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  const name = String(body?.name || "").trim();
  const author = String(body?.author || "").trim();
  const tracks = Array.isArray(body?.tracks)
    ? body.tracks.map(normalizeTrackInput).filter((t) => t.id && t.title)
    : [];

  if (!name || tracks.length === 0) {
    return jsonResponse({ error: "Missing album name or tracks" }, 400);
  }

  const firstArtist = author.split(/[,&]/)[0]?.trim() || "";
  const queries = firstArtist ? [`${name} ${firstArtist}`, name] : [name];

  let candidates: SaavnAlbumCandidate[] = [];
  for (const q of queries) {
    const search = await saavnFetch<{ results?: SaavnAlbumCandidate[] }>({
      __call: "search.getAlbumResults",
      q,
      n: "10",
    });
    if (search.results?.length) {
      candidates = search.results;
      break;
    }
  }

  if (candidates.length === 0) {
    return jsonResponse({ s: null }, 404, ALBUM_CACHE_CONTROL);
  }

  const scored = candidates
    .map((c) => ({
      c,
      score: scoreAlbumCandidate(
        { name, author, year: body.year, trackCount: tracks.length },
        c,
      ),
    }))
    .sort((a, b) => b.score - a.score);

  const best = scored[0];
  if (!best || best.score < MIN_ALBUM_SCORE) {
    return jsonResponse({ s: null }, 404, ALBUM_CACHE_CONTROL);
  }

  const details = await saavnFetch<SaavnAlbumDetails>({
    __call: "content.getAlbumDetails",
    albumid: best.c.id,
  });

  if (!details?.id || !details.list?.length) {
    return jsonResponse({ s: null }, 404, ALBUM_CACHE_CONTROL);
  }

  const lean = buildLeanAlbumResponse(details, tracks, decryptMediaUrl);
  return jsonResponse(lean, 200, ALBUM_CACHE_CONTROL);
}

// --- GET /api/refresh?sid=<saavnId>: Re-resolve stale mediaStem ---

async function handleRefresh(request: Request, url: URL): Promise<Response> {
  if (!isAuthorized(request)) {
    return jsonResponse({ error: "Unauthorized" }, 403);
  }

  const sid = url.searchParams.get("sid")?.trim();
  if (!sid) {
    return jsonResponse({ error: "Missing sid parameter" }, 400);
  }

  const data = await saavnFetch<{ songs?: SaavnSongRaw[] } & Record<string, SaavnSongRaw>>({
    __call: "song.getDetails",
    pids: sid,
  });

  const song = data?.songs?.[0] || data?.[sid];
  const stem = extractMediaStem(
    decryptMediaUrl(song?.more_info?.encrypted_media_url || ""),
  );

  if (!stem) {
    return jsonResponse({ s: null }, 404);
  }

  return jsonResponse({ id: sid, m: stem }, 200, "public, s-maxage=86400");
}

// --- GET /?title=&artist=&duration=: Legacy single-song lookup ---

async function handleLegacySongLookup(url: URL): Promise<Response> {
  const title = url.searchParams.get("title");
  const artist = url.searchParams.get("artist");
  const durationParam = url.searchParams.get("duration");

  if (!title || !artist) {
    return new Response("Missing title or artist parameters", { status: 400 });
  }

  const searchQuery = `${title.replace(/\(.*?\)/g, "")} ${artist}`;
  const data = await saavnFetch<{ results?: SaavnSongRaw[] }>({
    __call: "search.getResults",
    q: searchQuery,
    p: "0",
    n: "10",
  });

  if (!data.results?.length) {
    return new Response("Music stream not found in JioSaavn results", { status: 404 });
  }

  const normalizeString = (str: string) =>
    str.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const clean = (str: string) =>
    normalizeString(str)
      .toLowerCase()
      .replace(/&amp;/g, " ")
      .replace(/&/g, " ")
      .replace(/\s+/g, " ")
      .trim();

  const matchingTrack = data.results.find((raw) => {
    const info = raw.more_info;
    const primaryArtists =
      info?.artistMap?.primary_artists?.map((a: SaavnArtistRef) => a.name.trim()) || [];
    const singers =
      info?.artistMap?.artists
        ?.filter((a: SaavnArtistRef) => a.role === "singer")
        .map((a: SaavnArtistRef) => a.name.trim()) || [];
    const allArtists = [...primaryArtists, ...singers];

    const artistMatches = allArtists.some((name) =>
      normalizeString(name)
        .toLowerCase()
        .startsWith(normalizeString(artist).toLowerCase()),
    );
    const titleMatches = clean(raw.title).startsWith(clean(title));

    let durationMatches = true;
    if (durationParam) {
      const target = parseDurationToSeconds(durationParam);
      const actual = info?.duration ? Number(info.duration) : null;
      durationMatches =
        target !== null && actual !== null && Math.abs(actual - target) < 2;
    }

    return titleMatches && artistMatches && durationMatches;
  });

  const stem = extractMediaStem(
    decryptMediaUrl(matchingTrack?.more_info?.encrypted_media_url || ""),
  );
  if (!stem) {
    return new Response("Music stream not found in JioSaavn results", { status: 404 });
  }

  return new Response(stem, {
    status: 200,
    headers: { "Content-Type": "text/plain" },
  });
}

// --- Vercel Bun Entrypoint ---

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204 });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      if (path === "/api/map" || path === "/map") {
        if (request.method !== "POST") {
          return jsonResponse({ error: "Method not allowed" }, 405);
        }
        return await handleAlbumMap(request);
      }

      if (path === "/api/refresh" || path === "/refresh") {
        return await handleRefresh(request, url);
      }

      if (path === "/health" || path === "/api/health") {
        return jsonResponse({ ok: true, region: "bom1" });
      }

      return await handleLegacySongLookup(url);
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : "Internal Server Error";
      console.error("Error in fast-saavn API:", message);
      return jsonResponse({ error: message }, 500);
    }
  },
};
