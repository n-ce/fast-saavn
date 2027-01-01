// Incremental weekly Moods & Genres harvester for JSYTM.
// Usage: bun scripts/harvest.ts [--out=out] [--max-playlists=250] [--max-albums=400] [--concurrency=4]
//
// Reads previous snapshot from <out>/ if present and skips any ID already indexed.
// Writes:
//   <out>/mpreb/<00..ff>.json      canonical albums (with olak ref & inline track IDs)
//   <out>/olak5uy/<00..ff>.json    pure ATV tracklists
//   <out>/rdclak5uy/<00..ff>.json  purified playlists (OMVs replaced with ATVs via omv_map)
//   <out>/omv_map/<00..ff>.json    reverse index: omvId -> [mprebId, pos]
//   <out>/songs.json               release asset (not committed to git)
//   <out>/videos.json              release asset (not committed to git)
//   <out>/delta.json               new rows only -> pushed to Cloudflare D1
//   <out>/state.json               summary manifest

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  fetchAlbum,
  fetchCategoryPlaylistIds,
  fetchMoodsAndGenres,
  fetchPlaylist,
  shardHex,
  type RawTrack,
} from "./innertube";

interface StoredAlbum {
  olak?: string;
  n: string;
  au: string;
  ai?: string;
  y?: string;
  im?: string;
  t: string[]; // canonical ATV trackIds in album order
}

interface StoredPlaylist {
  n: string;
  im?: string;
  c: string[]; // category tags (mood/genre slugs)
  t: string[]; // purified trackIds (OMVs replaced by ATVs where mapped)
}

interface StoredTrack {
  n: string;
  au?: string;
  ai?: string;
  al?: string;
  p?: number;
  d?: number;
}

function argVal(name: string, fallback: string): string {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

const OUT_DIR = argVal("out", "out");
const MAX_PLAYLISTS = Number(argVal("max-playlists", "250"));
const MAX_ALBUMS = Number(argVal("max-albums", "400"));
const CONCURRENCY = Math.max(1, Number(argVal("concurrency", "4")));

function loadShards<T>(subdir: string): Record<string, T> {
  const dir = join(OUT_DIR, subdir);
  const all: Record<string, T> = {};
  if (!existsSync(dir)) return all;
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    const parsed = JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, T>;
    Object.assign(all, parsed);
  }
  return all;
}

function writeShards<T>(subdir: string, data: Record<string, T>): void {
  const dir = join(OUT_DIR, subdir);
  mkdirSync(dir, { recursive: true });
  const buckets = new Map<string, Record<string, T>>();
  for (const [id, value] of Object.entries(data)) {
    const h = shardHex(id);
    let b = buckets.get(h);
    if (!b) {
      b = {};
      buckets.set(h, b);
    }
    b[id] = value;
  }
  for (const [h, obj] of buckets) {
    writeFileSync(join(dir, `${h}.json`), JSON.stringify(obj));
  }
}

function loadJsonFile<T>(file: string, fallback: T): T {
  const p = join(OUT_DIR, file);
  if (!existsSync(p)) return fallback;
  return JSON.parse(readFileSync(p, "utf8")) as T;
}

async function mapPool<T>(
  items: T[],
  limit: number,
  worker: (item: T, idx: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const i = cursor++;
      await worker(items[i], i);
    }
  });
  await Promise.all(runners);
}

async function main() {
  const startedAt = new Date().toISOString();
  mkdirSync(OUT_DIR, { recursive: true });

  // 1. Restore previous snapshot (skip already-indexed IDs)
  const mpreb = loadShards<StoredAlbum>("mpreb");
  const olak5uy = loadShards<string[]>("olak5uy");
  const rdclak5uy = loadShards<StoredPlaylist>("rdclak5uy");
  const omvMap = loadShards<[string, number]>("omv_map");
  const songs = loadJsonFile<Record<string, StoredTrack>>("songs.json", {});
  const videos = loadJsonFile<Record<string, StoredTrack>>("videos.json", {});

  const delta = {
    albums: [] as Array<{
      id: string;
      olak_id?: string;
      name: string;
      author: string;
      author_id?: string;
      year?: string;
      img?: string;
    }>,
    songs: [] as Array<{
      id: string;
      album_id?: string;
      pos?: number;
      title: string;
      author?: string;
      author_id?: string;
      duration?: number;
    }>,
    omv_map: [] as Array<[string, string, number]>,
  };

  console.log(
    `[harvest] Loaded snapshot: mpreb=${Object.keys(mpreb).length}, olak=${Object.keys(olak5uy).length}, rdclak=${Object.keys(rdclak5uy).length}, omv_map=${Object.keys(omvMap).length}, songs=${Object.keys(songs).length}`,
  );

  // 2. Discover RDCLAK5uy_ playlists from Moods & Genres
  const chips = await fetchMoodsAndGenres();
  console.log(`[harvest] Found ${chips.length} MGR mood/genre chips`);

  const discoveredPlaylists = new Map<string, Set<string>>();
  await mapPool(chips, CONCURRENCY, async (chip) => {
    try {
      const pids = await fetchCategoryPlaylistIds(chip.params);
      for (const pid of pids) {
        let tags = discoveredPlaylists.get(pid);
        if (!tags) {
          tags = new Set();
          discoveredPlaylists.set(pid, tags);
        }
        tags.add(`${chip.type}:${chip.slug}`);
      }
    } catch (err) {
      console.warn(`[harvest] Failed category ${chip.slug}:`, err);
    }
  });

  // Queue strictly unseen RDCLAK5uy_ IDs (plus 1-hop related playlists discovered during fetch)
  const playlistQueue = [...discoveredPlaylists.keys()].filter(
    (pid) => !(pid in rdclak5uy),
  );
  const queuedSet = new Set(playlistQueue);
  const pendingAlbums = new Set<string>();
  let fetchedPlaylists = 0;

  while (playlistQueue.length > 0 && fetchedPlaylists < MAX_PLAYLISTS) {
    const batch = playlistQueue.splice(
      0,
      Math.min(CONCURRENCY, MAX_PLAYLISTS - fetchedPlaylists),
    );
    await mapPool(batch, CONCURRENCY, async (pid) => {
      try {
        const pl = await fetchPlaylist(pid);
        fetchedPlaylists++;
        const tags = [...(discoveredPlaylists.get(pid) || [])];

        for (const t of pl.tracks) {
          if (t.isAtv) {
            if (!(t.id in songs)) {
              songs[t.id] = {
                n: t.title,
                au: t.author || undefined,
                ai: t.authorId,
                al: t.albumId,
                d: t.durationSec,
              };
            }
            if (t.albumId && !(t.albumId in mpreb)) {
              pendingAlbums.add(t.albumId);
            }
          } else if (!(t.id in videos)) {
            videos[t.id] = {
              n: t.title,
              au: t.author || undefined,
              ai: t.authorId,
              d: t.durationSec,
            };
          }
        }

        rdclak5uy[pid] = {
          n: pl.title,
          im: pl.img,
          c: tags,
          t: pl.tracks.map((t) => t.id),
        };

        // Enqueue newly seen related RDCLAK5uy_ playlists (bounded by MAX_PLAYLISTS)
        for (const rel of pl.relatedPlaylistIds) {
          if (!(rel in rdclak5uy) && !queuedSet.has(rel)) {
            queuedSet.add(rel);
            playlistQueue.push(rel);
          }
        }
      } catch (err) {
        console.warn(`[harvest] Failed playlist ${pid}:`, err);
      }
    });
  }

  console.log(
    `[harvest] Fetched ${fetchedPlaylists} new playlists; ${pendingAlbums.size} new MPREb_ albums discovered`,
  );

  // 3. Fetch new MPREb_ albums + OLAK5uy_ pure ATV lists and build omv_map
  const albumIds = [...pendingAlbums].slice(0, MAX_ALBUMS);
  let fetchedAlbums = 0;
  let newOmvLinks = 0;

  await mapPool(albumIds, CONCURRENCY, async (albumId) => {
    try {
      const album = await fetchAlbum(albumId);
      if (!album) return;
      fetchedAlbums++;

      let atvTracks: RawTrack[] = album.contentTracks;
      if (album.olakId && !(album.olakId in olak5uy)) {
        try {
          const pl = await fetchPlaylist(album.olakId);
          if (pl.tracks.length > 0) {
            atvTracks = pl.tracks;
            olak5uy[album.olakId] = pl.tracks.map((t) => t.id);
          }
        } catch (err) {
          console.warn(`[harvest] Failed OLAK playlist ${album.olakId}:`, err);
        }
      } else if (album.olakId && olak5uy[album.olakId]) {
        // Already had OLAK tracklist; keep contentTracks only for OMV diff
      }

      // Deterministic OMV -> (mprebId, pos) bridge when contents[i] !== atvTracks[i]
      const pairLen = Math.min(album.contentTracks.length, atvTracks.length);
      for (let i = 0; i < pairLen; i++) {
        const raw = album.contentTracks[i];
        const atv = atvTracks[i];
        if (raw.id !== atv.id && !(raw.id in omvMap)) {
          omvMap[raw.id] = [album.id, i];
          delta.omv_map.push([raw.id, album.id, i]);
          newOmvLinks++;
        }
      }

      // Persist canonical ATV songs + delta
      atvTracks.forEach((t, pos) => {
        const rec: StoredTrack = {
          n: t.title,
          au: t.author || album.author || undefined,
          ai: t.authorId || album.authorId,
          al: album.id,
          p: pos,
          d: t.durationSec,
        };
        const isNew = !(t.id in songs);
        songs[t.id] = rec;
        if (isNew || !delta.songs.some((d) => d.id === t.id)) {
          delta.songs.push({
            id: t.id,
            album_id: album.id,
            pos,
            title: t.title,
            author: rec.au,
            author_id: rec.ai,
            duration: t.durationSec,
          });
        }
      });

      mpreb[album.id] = {
        olak: album.olakId,
        n: album.name,
        au: album.author,
        ai: album.authorId,
        y: album.year,
        im: album.img,
        t: atvTracks.map((t) => t.id),
      };

      delta.albums.push({
        id: album.id,
        olak_id: album.olakId,
        name: album.name,
        author: album.author,
        author_id: album.authorId,
        year: album.year,
        img: album.img,
      });
    } catch (err) {
      console.warn(`[harvest] Failed album ${albumId}:`, err);
    }
  });

  // 4. Purify all RDCLAK5uy_ playlists using the updated omv_map
  let purifiedCount = 0;
  for (const pl of Object.values(rdclak5uy)) {
    pl.t = pl.t.map((id) => {
      const link = omvMap[id];
      if (!link) return id;
      const atvId = mpreb[link[0]]?.t?.[link[1]];
      if (atvId && atvId !== id) {
        purifiedCount++;
        return atvId;
      }
      return id;
    });
  }

  // 5. Write sharded outputs + release assets + delta
  writeShards("mpreb", mpreb);
  writeShards("olak5uy", olak5uy);
  writeShards("rdclak5uy", rdclak5uy);
  writeShards("omv_map", omvMap);
  writeFileSync(join(OUT_DIR, "songs.json"), JSON.stringify(songs));
  writeFileSync(join(OUT_DIR, "videos.json"), JSON.stringify(videos));
  writeFileSync(join(OUT_DIR, "delta.json"), JSON.stringify(delta));

  const state = {
    startedAt,
    finishedAt: new Date().toISOString(),
    newPlaylists: fetchedPlaylists,
    newAlbums: fetchedAlbums,
    newOmvLinks,
    purifiedRefs: purifiedCount,
    totals: {
      mpreb: Object.keys(mpreb).length,
      olak5uy: Object.keys(olak5uy).length,
      rdclak5uy: Object.keys(rdclak5uy).length,
      omv_map: Object.keys(omvMap).length,
      songs: Object.keys(songs).length,
      videos: Object.keys(videos).length,
    },
    delta: {
      albums: delta.albums.length,
      songs: delta.songs.length,
      omv_map: delta.omv_map.length,
    },
  };
  writeFileSync(join(OUT_DIR, "state.json"), JSON.stringify(state, null, 2));
  console.log("[harvest] Done:", JSON.stringify(state));
}

main().catch((err) => {
  console.error("[harvest] Fatal:", err);
  process.exit(1);
});
