// Shared JioSaavn normalization, album matching, and track inference logic.
// Zero external dependencies — runs on Bun (Vercel bom1).

export interface AlbumTrackInput {
  id: string;
  title: string;
  duration: number; // seconds
}

/** Accepts either object form or compact tuple [id, title, durationSec]. */
export type RawTrackInput = AlbumTrackInput | [string, string, number];

export interface MapAlbumRequest {
  name: string;
  author: string;
  year?: string | number;
  tracks: RawTrackInput[];
}

export interface SaavnArtistRef {
  id: string;
  name: string;
  role: string;
  type: string;
  perma_url: string;
}

export interface SaavnAlbumCandidate {
  id: string;
  title: string;
  subtitle: string;
  year?: string;
  explicit_content?: string;
  language?: string;
  more_info?: {
    song_count?: string;
    artistMap?: {
      primary_artists?: SaavnArtistRef[];
      featured_artists?: SaavnArtistRef[];
    };
  };
}

export interface SaavnSongRaw {
  id: string;
  title: string;
  subtitle?: string;
  explicit_content?: string;
  language?: string;
  image?: string;
  more_info?: {
    duration?: string | number;
    encrypted_media_url?: string;
    "320kbps"?: string;
    is_dolby_content?: boolean;
    has_lyrics?: string;
    label?: string;
    release_date?: string;
    album_id?: string;
    artistMap?: {
      primary_artists?: SaavnArtistRef[];
      featured_artists?: SaavnArtistRef[];
      artists?: SaavnArtistRef[];
    };
  };
}

export interface SaavnAlbumDetails {
  id: string;
  title: string;
  subtitle?: string;
  year?: string;
  language?: string;
  explicit_content?: string;
  image?: string;
  list_count?: string;
  more_info?: {
    copyright_text?: string;
    label_url?: string;
    is_dolby_content?: boolean;
  };
  list?: SaavnSongRaw[];
}

/**
 * Compact track tuple: [saavnId, mediaStem, durationSec, flags?]
 * flags bitmask (omitted when 0):
 *   1 = 320kbps available
 *   2 = explicit (only set when different from album `x`)
 *   4 = dolby content
 *   8 = has lyrics
 */
export type MappedTrackTuple =
  | [string, string, number]
  | [string, string, number, number];

export interface LeanAlbumMapResponse {
  a: string; // saavn album_id
  d?: string; // release_date (YYYY-MM-DD or YYYY)
  l?: string; // short language code
  lb?: string; // label name
  x?: 1; // explicit (omitted when 0)
  i?: string; // image stem (client expands https://c.saavncdn.com/${i}-500x500.jpg)
  t: Record<string, MappedTrackTuple>; // ytId -> [saavnId, mediaStem, dur, flags?]
}

const LANG_CODES: Record<string, string> = {
  english: "en",
  hindi: "hi",
  tamil: "ta",
  telugu: "te",
  malayalam: "ml",
  kannada: "kn",
  punjabi: "pa",
  bengali: "bn",
  marathi: "mr",
  gujarati: "gu",
  bhojpuri: "bho",
  french: "fr",
  spanish: "es",
  japanese: "ja",
  korean: "ko",
  instrumental: "ins",
};

export function decodeHtml(s: string): string {
  return (s || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

export function normTitle(s: string): string {
  return decodeHtml(s)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(
      /\b(original motion picture soundtrack|ost|deluxe edition|deluxe|expanded edition|explicit|clean|remastered|remaster|bonus track version|from\s+"[^"]+")\b/g,
      " ",
    )
    .replace(/[\(\[\{].*?[\)\]\}]/g, (m) => {
      if (
        /remix|reprise|acoustic|live|instrumental|unplugged|version|edit|radio|male|female|duet|slowed|reverb|lofi|lo-fi|part\s*\d|pt\.?\s*\d|interlude|theme/i.test(
          m,
        )
      ) {
        return ` ${m.slice(1, -1)} `;
      }
      return " ";
    })
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normFuzzyKey(s: string): string {
  return normTitle(s)
    .replace(/\s+/g, "")
    .replace(/aa/g, "a")
    .replace(/ee/g, "i")
    .replace(/oo/g, "u")
    .replace(/ey\b/g, "e");
}

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  const str = s.replace(/\s+/g, " ");
  if (str.length < 2) return m;
  for (let i = 0; i < str.length - 1; i++) {
    const bg = str.slice(i, i + 2);
    m.set(bg, (m.get(bg) || 0) + 1);
  }
  return m;
}

export function diceSimilarity(a: string, b: string): number {
  const A = normTitle(a);
  const B = normTitle(b);
  if (A === B && A.length > 0) return 1;
  const fA = normFuzzyKey(a);
  const fB = normFuzzyKey(b);
  if (fA === fB && fA.length > 0) return 0.95;
  const bA = bigrams(A);
  const bB = bigrams(B);
  if (bA.size === 0 || bB.size === 0) return 0;
  let overlap = 0;
  for (const [k, v] of bA) overlap += Math.min(v, bB.get(k) || 0);
  let total = 0;
  for (const v of bA.values()) total += v;
  for (const v of bB.values()) total += v;
  return total > 0 ? (2 * overlap) / total : 0;
}

function tokenOverlap(a: string, b: string): number {
  const A = new Set(normTitle(a).split(" ").filter(Boolean));
  const B = new Set(normTitle(b).split(" ").filter(Boolean));
  if (A.size === 0) return 0.5;
  let hits = 0;
  for (const t of A) if (B.has(t)) hits++;
  return hits / A.size;
}

export function normalizeTrackInput(t: RawTrackInput): AlbumTrackInput {
  if (Array.isArray(t)) {
    return {
      id: String(t[0] || ""),
      title: String(t[1] || ""),
      duration: Number(t[2]) || 0,
    };
  }
  return {
    id: String(t.id || ""),
    title: String(t.title || ""),
    duration: Number(t.duration) || 0,
  };
}

export function extractMediaStem(fullUrl: string): string {
  return fullUrl.replace(/^https?:\/\/aac\.saavncdn\.com\/(.*?)_\d+\.mp4$/, "$1");
}

export function extractImageStem(url?: string): string | undefined {
  if (!url) return undefined;
  const m = url.match(/^https?:\/\/c\.saavncdn\.com\/(.+?)-\d+x\d+\.(?:jpg|webp|png)$/);
  return m ? m[1] : undefined;
}

export function shortLang(lang?: string): string | undefined {
  if (!lang) return undefined;
  const key = lang.toLowerCase().trim();
  return LANG_CODES[key] || (key.length <= 3 ? key : key.slice(0, 2));
}

export function scoreAlbumCandidate(
  yt: { name: string; author: string; year?: string | number; trackCount: number },
  c: SaavnAlbumCandidate,
): number {
  const titleSim = diceSimilarity(yt.name, c.title);
  const ytDeluxe = /deluxe|expanded|extended|bonus/i.test(yt.name);
  const cDeluxe = /deluxe|expanded|extended|bonus/i.test(c.title);
  const editionPenalty = ytDeluxe !== cDeluxe ? -0.06 : 0;

  const cArtists = [
    ...(c.more_info?.artistMap?.primary_artists?.map((a) => a.name) || []),
    c.subtitle || "",
  ].join(" ");
  const artistSim = tokenOverlap(yt.author, cArtists);

  const ytYear = Number(yt.year);
  const cYear = Number(c.year);
  const yearScore =
    ytYear && cYear
      ? Math.abs(ytYear - cYear) === 0
        ? 1
        : Math.abs(ytYear - cYear) === 1
          ? 0.7
          : 0
      : 0.5;

  const ytCnt = yt.trackCount;
  const cCnt = Number(c.more_info?.song_count || 0);
  const countScore =
    ytCnt && cCnt
      ? Math.max(0, 1 - Math.abs(ytCnt - cCnt) / Math.max(ytCnt, cCnt))
      : 0.5;

  const explicitBonus = c.explicit_content === "1" ? 0.01 : 0;
  return (
    titleSim * 0.42 +
    artistSim * 0.25 +
    yearScore * 0.13 +
    countScore * 0.2 +
    editionPenalty +
    explicitBonus
  );
}

function hasVersionConflict(a: string, b: string): boolean {
  return (
    /remix/i.test(a) !== /remix/i.test(b) ||
    /reprise/i.test(a) !== /reprise/i.test(b) ||
    /acoustic|unplugged/i.test(a) !== /acoustic|unplugged/i.test(b) ||
    /instrumental/i.test(a) !== /instrumental/i.test(b)
  );
}

export function matchAlbumTracks(
  ytTracks: AlbumTrackInput[],
  saavnTracks: SaavnSongRaw[],
  albumExplicit: boolean,
  decrypt: (encryptedUrl: string) => string,
): Record<string, MappedTrackTuple> {
  const sameLen = ytTracks.length === saavnTracks.length;
  const pairs: Array<{ i: number; j: number; total: number }> = [];

  for (let i = 0; i < ytTracks.length; i++) {
    const yt = ytTracks[i];
    for (let j = 0; j < saavnTracks.length; j++) {
      const s = saavnTracks[j];
      if (hasVersionConflict(yt.title, s.title)) continue;
      const titleSim = diceSimilarity(yt.title, s.title);
      if (titleSim < 0.6) continue;

      const sDur = Number(s.more_info?.duration || 0);
      const durDelta = yt.duration && sDur ? Math.abs(yt.duration - sDur) : 999;
      const durScore =
        durDelta <= 1
          ? 1
          : durDelta <= 3
            ? 0.92
            : durDelta <= 5
              ? 0.75
              : durDelta <= 10
                ? 0.4
                : 0;

      const idxDelta = Math.abs(i - j);
      const posScore =
        idxDelta === 0 ? 1 : idxDelta === 1 ? 0.6 : sameLen ? 0.1 : 0.3;

      const total = titleSim * 0.52 + durScore * 0.33 + posScore * 0.15;
      if (total >= 0.68) {
        pairs.push({ i, j, total });
      }
    }
  }

  pairs.sort((a, b) => b.total - a.total);

  const usedY = new Set<number>();
  const usedS = new Set<number>();
  const out: Record<string, MappedTrackTuple> = {};

  for (const p of pairs) {
    if (usedY.has(p.i) || usedS.has(p.j)) continue;
    const yt = ytTracks[p.i];
    const s = saavnTracks[p.j];
    const decrypted = decrypt(s.more_info?.encrypted_media_url || "");
    const stem = extractMediaStem(decrypted);
    if (!stem) continue;

    usedY.add(p.i);
    usedS.add(p.j);

    const dur = Number(s.more_info?.duration || yt.duration || 0);
    let flags = 0;
    if (s.more_info?.["320kbps"] === "true") flags |= 1;
    const songExplicit = s.explicit_content === "1";
    if (songExplicit !== albumExplicit) flags |= 2;
    if (s.more_info?.is_dolby_content) flags |= 4;
    if (s.more_info?.has_lyrics === "true") flags |= 8;

    out[yt.id] = flags > 0 ? [s.id, stem, dur, flags] : [s.id, stem, dur];
  }

  return out;
}

export function buildLeanAlbumResponse(
  details: SaavnAlbumDetails,
  ytTracks: AlbumTrackInput[],
  decrypt: (encryptedUrl: string) => string,
): LeanAlbumMapResponse {
  const albumExplicit = details.explicit_content === "1";
  const firstSong = details.list?.[0];
  const res: LeanAlbumMapResponse = {
    a: details.id,
    t: matchAlbumTracks(ytTracks, details.list || [], albumExplicit, decrypt),
  };

  const releaseDate = firstSong?.more_info?.release_date || details.year;
  if (releaseDate) res.d = releaseDate;

  const lang = shortLang(details.language || firstSong?.language);
  if (lang) res.l = lang;

  const label = firstSong?.more_info?.label;
  if (label) res.lb = decodeHtml(label);

  if (albumExplicit) res.x = 1;

  const imgStem = extractImageStem(details.image || firstSong?.image);
  if (imgStem) res.i = imgStem;

  return res;
}
