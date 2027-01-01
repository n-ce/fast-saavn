// Minimal zero-dependency YouTube Music (WEB_REMIX) InnerTube client for weekly MGR harvesting.
// Never calls getInfo / direct player endpoints — strictly browse payloads.

const BROWSE_URL =
  "https://music.youtube.com/youtubei/v1/browse?key=AIzaSyC9XL3ZjWddXya6X74dJoCTL-WEYFDNX30&prettyPrint=false";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";
const CLIENT_VERSION = "1.20261020.10.00";

export interface CategoryChip {
  type: "mood" | "genre";
  slug: string;
  title: string;
  params: string;
}

export interface RawTrack {
  id: string;
  title: string;
  author: string;
  authorId?: string;
  albumId?: string;
  durationSec?: number;
  isAtv: boolean;
}

export interface AlbumFetchResult {
  id: string;
  olakId?: string;
  name: string;
  author: string;
  authorId?: string;
  year?: string;
  img?: string;
  contentTracks: RawTrack[]; // album.contents (may contain swapped OMVs at index #i)
}

export interface PlaylistFetchResult {
  id: string;
  title: string;
  img?: string;
  tracks: RawTrack[];
  relatedPlaylistIds: string[];
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, "")
    .replace(/[\s_-]+/g, "_")
    .replace(/^-+|-+$/g, "");
}

export function extractThumbnailId(url?: string): string | undefined {
  if (!url) return undefined;
  const gMatch = url.match(/lh3\.googleusercontent\.com\/([^=?]+)/);
  if (gMatch) return gMatch[1];
  const yMatch = url.match(/yt3\.googleusercontent\.com\/([^=?]+)/);
  if (yMatch) return yMatch[1];
  return undefined;
}

export function parseDurationSec(text?: string): number | undefined {
  if (!text) return undefined;
  const clean = text.trim();
  if (/^\d+$/.test(clean)) return Number(clean);
  const parts = clean.split(":").map(Number);
  if (parts.some((n) => Number.isNaN(n))) return undefined;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return undefined;
}

/** Lowercase 2-hex-digit FNV-1a bucket (00..ff) — safe on all OSes & ID prefixes. */
export function shardHex(id: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return ((hash >>> 0) & 0xff).toString(16).padStart(2, "0");
}

async function browse(
  payload: Record<string, unknown>,
  referer = "https://music.youtube.com/",
  retries = 3,
): Promise<any> {
  const body = JSON.stringify({
    context: {
      client: {
        clientName: "WEB_REMIX",
        clientVersion: CLIENT_VERSION,
        hl: "en",
        gl: "US",
      },
    },
    ...payload,
  });

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(BROWSE_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": USER_AGENT,
          Origin: "https://music.youtube.com",
          Referer: referer,
        },
        body,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      if (attempt === retries) throw err;
      await new Promise((r) => setTimeout(r, 800 * attempt));
    }
  }
}

export async function fetchMoodsAndGenres(): Promise<CategoryChip[]> {
  const data = await browse(
    { browseId: "FEmusic_moods_and_genres" },
    "https://music.youtube.com/moods_and_genres",
  );
  const sections =
    data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer
      ?.content?.sectionListRenderer?.contents || [];

  const chips: CategoryChip[] = [];
  for (const sec of sections) {
    const grid = sec.gridRenderer;
    const header =
      grid?.header?.gridHeaderRenderer?.title?.runs?.[0]?.text?.toLowerCase() || "";
    const type: "mood" | "genre" = header.includes("genre") ? "genre" : "mood";

    for (const item of grid?.items || []) {
      const btn = item.musicNavigationButtonRenderer;
      const title = btn?.buttonText?.runs?.[0]?.text?.trim();
      const params =
        btn?.clickCommand?.browseEndpoint?.params ||
        btn?.navigationEndpoint?.browseEndpoint?.params;
      if (title && params) {
        chips.push({ type, slug: slugify(title), title, params });
      }
    }
  }
  return chips;
}

export interface MgrShelfItem {
  t: "p" | "a" | "s" | "v"; // p=RDCLAK5uy_ playlist, a=MPREb_ album, s=ATV song, v=OMV/video
  id: string;
  n: string;
  au?: string;
  im?: string;
}

export interface MgrShelf {
  n: string;
  items: MgrShelfItem[];
  sub?: Array<{ n: string; items: MgrShelfItem[] }>; // Layer 3 sub-shelves (Spotlight, Featured playlists — never Community)
}

export interface MgrCategoryData {
  type: "mood" | "genre";
  slug: string;
  title: string;
  shelves: MgrShelf[];
}

function parseCategorySections(sections: any[]): {
  shelves: Array<{
    shelf: MgrShelf;
    moreParams?: string;
  }>;
} {
  const out: Array<{ shelf: MgrShelf; moreParams?: string }> = [];
  for (const sec of sections) {
    const shelfRenderer = sec?.musicCarouselShelfRenderer || sec?.gridRenderer;
    if (!shelfRenderer) continue;

    const shelfTitle: string =
      shelfRenderer?.header?.musicCarouselShelfBasicHeaderRenderer?.title?.runs
        ?.map((r: any) => r.text)
        .join("")
        .trim() ||
      shelfRenderer?.header?.gridHeaderRenderer?.title?.runs
        ?.map((r: any) => r.text)
        .join("")
        .trim() ||
      "";

    // Strictly skip Community playlists shelves
    if (/community/i.test(shelfTitle)) continue;

    const moreEp =
      shelfRenderer?.header?.musicCarouselShelfBasicHeaderRenderer
        ?.moreContentButton?.buttonRenderer?.navigationEndpoint?.browseEndpoint;
    const moreParams: string | undefined =
      moreEp?.browseId === "FEmusic_moods_and_genres_category" && moreEp?.params
        ? moreEp.params
        : undefined;

    const rawItems = shelfRenderer.contents || shelfRenderer.items || [];
    const items: MgrShelfItem[] = [];

    for (const item of rawItems) {
      // Case 1: Two-row card (playlists, albums, singles, music videos)
      const r = item.musicTwoRowItemRenderer;
      if (r) {
        const title =
          r.title?.runs?.map((x: any) => x.text).join("").trim() || "";
        if (!title) continue;
        const thumbs =
          r.thumbnailRenderer?.musicThumbnailRenderer?.thumbnail?.thumbnails ||
          [];
        const im = extractThumbnailId(thumbs[thumbs.length - 1]?.url);
        const browseId: string =
          r.navigationEndpoint?.browseEndpoint?.browseId ||
          r.title?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId ||
          "";
        const watchPid: string =
          r.navigationEndpoint?.watchPlaylistEndpoint?.playlistId || "";
        const watchVid: string =
          r.navigationEndpoint?.watchEndpoint?.videoId || "";
        const mvType: string =
          r.navigationEndpoint?.watchEndpoint
            ?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig
            ?.musicVideoType || "";
        const au = r.subtitle?.runs
          ?.map((x: any) => x.text)
          .join("")
          .trim();

        const pid = watchPid || browseId.replace(/^VL/, "");
        // Strictly ignore community playlists (PL...) — keep only official RDCLAK5uy_
        if (pid.startsWith("RDCLAK5uy_")) {
          items.push({ t: "p", id: pid, n: title, im });
        } else if (browseId.startsWith("MPREb_")) {
          items.push({ t: "a", id: browseId, n: title, au: au || undefined, im });
        } else if (watchVid && watchVid.length === 11) {
          const isAtv = mvType.includes("ATV");
          items.push({
            t: isAtv ? "s" : "v",
            id: watchVid,
            n: title,
            au: au || undefined,
            im,
          });
        }
        continue;
      }

      // Case 2: Responsive list row (songs / videos inside genre shelves)
      const parsed = parseListItem(item.musicResponsiveListItemRenderer);
      if (parsed) {
        items.push({
          t: parsed.isAtv ? "s" : "v",
          id: parsed.id,
          n: parsed.title,
          au: parsed.author || undefined,
        });
      }
    }

    if (items.length > 0) {
      out.push({ shelf: { n: shelfTitle || "Featured", items }, moreParams });
    }
  }
  return { shelves: out };
}

export async function fetchCategory(chip: CategoryChip): Promise<MgrCategoryData> {
  const data = await browse(
    { browseId: "FEmusic_moods_and_genres_category", params: chip.params },
    "https://music.youtube.com/moods_and_genres",
  );
  const sections =
    data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer
      ?.content?.sectionListRenderer?.contents || [];

  const parsed = parseCategorySections(sections);
  const shelves: MgrShelf[] = [];

  for (const { shelf, moreParams } of parsed.shelves) {
    // Expand Layer 3 "More" shelves on moods (Spotlight & Featured playlists only; Community skipped)
    if (chip.type === "mood" && moreParams) {
      try {
        const l3Data = await browse(
          { browseId: "FEmusic_moods_and_genres_category", params: moreParams },
          "https://music.youtube.com/moods_and_genres",
        );
        const l3Sections =
          l3Data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]
            ?.tabRenderer?.content?.sectionListRenderer?.contents || [];
        const sub = parseCategorySections(l3Sections).shelves.map(
          (x) => ({ n: x.shelf.n, items: x.shelf.items }),
        );
        if (sub.length > 0) {
          // Deduplicate Layer 2 inline items that also appear inside sub-shelves
          shelf.sub = sub;
          shelf.items = [];
        }
      } catch {
        // Keep Layer 2 items on transient error
      }
    }
    shelves.push(shelf);
  }

  return { type: chip.type, slug: chip.slug, title: chip.title, shelves };
}

export async function fetchCategoryPlaylistIds(params: string): Promise<string[]> {
  const cat = await fetchCategory({ type: "mood", slug: "", title: "", params });
  const ids = new Set<string>();
  for (const s of cat.shelves) {
    for (const item of s.items) {
      if (item.t === "p") ids.add(item.id);
    }
  }
  return [...ids];
}

function parseListItem(r: any, fallbackAuthor = "", fallbackAuthorId?: string): RawTrack | null {
  if (!r) return null;
  const playEndpoint =
    r.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
      ?.playNavigationEndpoint?.watchEndpoint ||
    r.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]
      ?.navigationEndpoint?.watchEndpoint;
  const id: string | undefined =
    r.playlistItemData?.videoId || playEndpoint?.videoId;
  if (!id || id.length !== 11) return null;

  const title: string =
    r.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs
      ?.map((x: any) => x.text)
      .join("")
      .trim() || "";
  if (!title) return null;

  const mvType: string =
    playEndpoint?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig
      ?.musicVideoType || "";
  const thumbs =
    r.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
  const w = thumbs[0]?.width || 0;
  const h = thumbs[0]?.height || 0;
  const isAtv = mvType
    ? mvType.includes("ATV")
    : w > 0 && h > 0 && w === h;

  const col1Runs =
    r.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [];
  let author = fallbackAuthor;
  let authorId = fallbackAuthorId;
  let albumId: string | undefined;

  const artistNames: string[] = [];
  let afterBullet = false;
  for (const run of col1Runs) {
    const t = run.text?.trim();
    if (!t) continue;
    if (t === "•") {
      afterBullet = true;
      continue;
    }
    const bid: string = run.navigationEndpoint?.browseEndpoint?.browseId || "";
    const pageType: string =
      run.navigationEndpoint?.browseEndpoint
        ?.browseEndpointContextSupportedConfigs
        ?.browseEndpointContextMusicConfig?.pageType || "";
    if (!afterBullet && pageType === "MUSIC_PAGE_TYPE_ARTIST") {
      artistNames.push(t);
      if (!authorId && bid.startsWith("UC")) authorId = bid;
    } else if (bid.startsWith("MPREb_")) {
      albumId = bid;
    }
  }
  if (artistNames.length > 0) author = artistNames.join(", ");

  // Check col2 for album link on playlist rows
  if (!albumId) {
    const col2Runs =
      r.flexColumns?.[2]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [];
    for (const run of col2Runs) {
      const bid: string = run.navigationEndpoint?.browseEndpoint?.browseId || "";
      if (bid.startsWith("MPREb_")) {
        albumId = bid;
        break;
      }
    }
  }

  // Fallback menu album browseId (ATV only)
  if (!albumId) {
    for (const mi of r.menu?.menuRenderer?.items || []) {
      const bid: string =
        mi.menuNavigationItemRenderer?.navigationEndpoint?.browseEndpoint
          ?.browseId || "";
      if (bid.startsWith("MPREb_")) {
        albumId = bid;
        break;
      }
    }
  }

  const durText: string =
    r.fixedColumns?.[0]?.musicResponsiveListItemFixedColumnRenderer?.text
      ?.runs?.[0]?.text || "";

  return {
    id,
    title,
    author,
    authorId,
    albumId,
    durationSec: parseDurationSec(durText),
    isAtv,
  };
}

function findHeader(data: any): any {
  const twoCol = data?.contents?.twoColumnBrowseResultsRenderer;
  const headerItems =
    twoCol?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents || [];
  for (const c of headerItems) {
    if (c.musicResponsiveHeaderRenderer) return c.musicResponsiveHeaderRenderer;
    if (c.musicEditablePlaylistDetailHeaderRenderer?.header?.musicResponsiveHeaderRenderer) {
      return c.musicEditablePlaylistDetailHeaderRenderer.header.musicResponsiveHeaderRenderer;
    }
  }
  return (
    data?.header?.musicDetailHeaderRenderer ||
    data?.header?.musicResponsiveHeaderRenderer ||
    null
  );
}

function findShelfItems(data: any): any[] {
  const secs =
    data?.contents?.twoColumnBrowseResultsRenderer?.secondaryContents
      ?.sectionListRenderer?.contents ||
    data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer
      ?.content?.sectionListRenderer?.contents ||
    [];
  for (const s of secs) {
    if (s.musicPlaylistShelfRenderer?.contents) return s.musicPlaylistShelfRenderer.contents;
    if (s.musicShelfRenderer?.contents) return s.musicShelfRenderer.contents;
  }
  return [];
}

export async function fetchPlaylist(playlistId: string): Promise<PlaylistFetchResult> {
  const data = await browse({ browseId: `VL${playlistId}` });
  const header = findHeader(data);
  const title = header?.title?.runs?.map((r: any) => r.text).join("").trim() || "";
  const thumbs =
    header?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails ||
    header?.thumbnail?.croppedSquareThumbnailRenderer?.thumbnail?.thumbnails ||
    [];
  const img = extractThumbnailId(thumbs[thumbs.length - 1]?.url);

  const rawItems = findShelfItems(data);
  const tracks: RawTrack[] = [];
  for (const item of rawItems) {
    const parsed = parseListItem(item.musicResponsiveListItemRenderer);
    if (parsed) tracks.push(parsed);
  }

  // Collect related RDCLAK5uy_ playlists if carousel shelf exists
  const relatedPlaylistIds: string[] = [];
  const secs =
    data?.contents?.twoColumnBrowseResultsRenderer?.secondaryContents
      ?.sectionListRenderer?.contents || [];
  for (const s of secs) {
    for (const c of s.musicCarouselShelfRenderer?.contents || []) {
      const r = c.musicTwoRowItemRenderer;
      const bid: string =
        r?.navigationEndpoint?.browseEndpoint?.browseId || "";
      const pid = bid.replace(/^VL/, "");
      if (pid.startsWith("RDCLAK5uy_") && pid !== playlistId) {
        relatedPlaylistIds.push(pid);
      }
    }
  }

  return { id: playlistId, title, img, tracks, relatedPlaylistIds };
}

export async function fetchAlbum(albumId: string): Promise<AlbumFetchResult | null> {
  const data = await browse({ browseId: albumId });
  const header = findHeader(data);
  if (!header) return null;

  const name = header.title?.runs?.map((r: any) => r.text).join("").trim() || "";
  if (!name) return null;

  const subtitleRuns = header.subtitle?.runs || [];
  const straplineRuns = header.straplineTextOne?.runs || [];
  let author = "";
  let authorId: string | undefined;
  let year: string | undefined;

  for (const r of [...straplineRuns, ...subtitleRuns]) {
    const bid: string = r.navigationEndpoint?.browseEndpoint?.browseId || "";
    if (!author && bid.startsWith("UC")) {
      author = r.text?.trim() || "";
      authorId = bid;
    }
    if (!year && /^\d{4}$/.test(r.text?.trim() || "")) {
      year = r.text.trim();
    }
  }
  if (!author && straplineRuns.length > 0) {
    author = straplineRuns.map((r: any) => r.text).join("").trim();
  }

  const thumbs =
    header.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
  const img = extractThumbnailId(thumbs[thumbs.length - 1]?.url);

  // Extract OLAK5uy_ playlistId from Play button or menu
  let olakId: string | undefined;
  for (const b of header.buttons || []) {
    const pid: string =
      b.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint
        ?.playlistId ||
      b.musicPlayButtonRenderer?.playNavigationEndpoint?.watchPlaylistEndpoint
        ?.playlistId ||
      "";
    if (pid.startsWith("OLAK5uy_")) {
      olakId = pid;
      break;
    }
  }
  if (!olakId) {
    for (const mi of header.menu?.menuRenderer?.items || []) {
      const pid: string =
        mi.menuNavigationItemRenderer?.navigationEndpoint?.watchPlaylistEndpoint
          ?.playlistId || "";
      if (pid.startsWith("OLAK5uy_")) {
        olakId = pid;
        break;
      }
    }
  }

  const rawItems = findShelfItems(data);
  const contentTracks: RawTrack[] = [];
  for (const item of rawItems) {
    const parsed = parseListItem(item.musicResponsiveListItemRenderer, author, authorId);
    if (parsed) contentTracks.push(parsed);
  }

  return {
    id: albumId,
    olakId,
    name,
    author,
    authorId,
    year,
    img,
    contentTracks,
  };
}
