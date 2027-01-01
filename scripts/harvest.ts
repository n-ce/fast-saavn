// Incremental MGR harvester for JSYTM with persistent frontier queue & D1 write-quota cap.
// Usage: bun scripts/harvest.ts [--out=out] [--max-writes=65000] [--concurrency=6] [--max-minutes=30]
//
// Reads previous snapshot from <out>/ if present, resumes queued playlists/albums from queue.json,
// skips any ID already indexed, and stops cleanly at --max-writes D1 rows (or --max-minutes runtime).
// Writes:
//   <out>/mpreb/<00..ff>.json      canonical albums (with olak ref & inline track IDs)
//   <out>/olak5uy/<00..ff>.json    pure ATV tracklists
//   <out>/rdclak5uy/<00..ff>.json  purified playlists (OMVs replaced with ATVs via omv_map)
//   <out>/omv_map/<00..ff>.json    reverse index: omvId -> [mprebId, pos]
//   <out>/queue.json               persistent backlog of unseen playlists & albums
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
  fetchCategory,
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

interface FrontierQueue {
  playlists: string[];
  albums: string[];
  playlistTags: Record<string, string[]>;
}

function argVal(name: string, fallback: string): string {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

const OUT_DIR = argVal("out", "out");
const MAX_WRITES = Number(argVal("max-writes", "65000")); // Safe margin under D1's 100k/day free limit
const MAX_MINUTES = Number(argVal("max-minutes", "30")); // Leave buffer to push D1 & upload assets
const CONCURRENCY = Math.max(1, Number(argVal("concurrency", "6")));
const DEADLINE_MS = Date.now() + MAX_MINUTES * 60_000;
const hasTime = () => Date.now() < DEADLINE_MS;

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

  // 1. Restore previous snapshot + persistent frontier queue
  const mpreb = loadShards<StoredAlbum>("mpreb");
  const olak5uy = loadShards<string[]>("olak5uy");
  const rdclak5uy = loadShards<StoredPlaylist>("rdclak5uy");
  const omvMap = loadShards<[string, number]>("omv_map");
  const songs = loadJsonFile<Record<string, StoredTrack>>("songs.json", {});
  const videos = loadJsonFile<Record<string, StoredTrack>>("videos.json", {});
  const prevQueue = loadJsonFile<FrontierQueue>("queue.json", {
    playlists: [],
    albums: [],
    playlistTags: {},
  });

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
  const deltaSongIds = new Set<string>();
  const deltaAlbumIds = new Set<string>();
  const deltaOmvIds = new Set<string>();
  // D1 counts index updates as row writes: albums (PK + UNIQUE olak_id ≈ 2), songs (PK + idx_songs_album ≈ 2), omv_map (PK ≈ 1)
  const totalDeltaWrites = () =>
    delta.albums.length * 2 + delta.songs.length * 2 + delta.omv_map.length;

  console.log(
    `[harvest] Snapshot: mpreb=${Object.keys(mpreb).length}, olak=${Object.keys(olak5uy).length}, rdclak=${Object.keys(rdclak5uy).length}, omv_map=${Object.keys(omvMap).length}, songs=${Object.keys(songs).length} | backlog: pl=${prevQueue.playlists.length}, alb=${prevQueue.albums.length}`,
  );

  // 2. Seed playlist frontier from previous queue + live Moods & Genres chips
  const playlistTags = new Map<string, Set<string>>();
  for (const [pid, tags] of Object.entries(prevQueue.playlistTags || {})) {
    playlistTags.set(pid, new Set(tags));
  }

  const playlistSet = new Set<string>(
    prevQueue.playlists.filter((pid) => !(pid in rdclak5uy)),
  );
  const albumSet = new Set<string>(
    prevQueue.albums.filter((aid) => !(aid in mpreb)),
  );

  const chips = await fetchMoodsAndGenres();
  console.log(`[harvest] Layer 1: found ${chips.length} MGR mood/genre chips`);

  // Layer 1 + Layer 2: always write compact mgr/index.json + mgr/<slug>.json first
  const mgrDir = join(OUT_DIR, "mgr");
  mkdirSync(mgrDir, { recursive: true });
  const mgrIndex = {
    updatedAt: new Date().toISOString(),
    moods: chips
      .filter((c) => c.type === "mood")
      .map((c) => ({ slug: c.slug, title: c.title })),
    genres: chips
      .filter((c) => c.type === "genre")
      .map((c) => ({ slug: c.slug, title: c.title })),
  };
  writeFileSync(join(mgrDir, "index.json"), JSON.stringify(mgrIndex));

  await mapPool(chips, CONCURRENCY, async (chip) => {
    try {
      const cat = await fetchCategory(chip);
      writeFileSync(join(mgrDir, `${chip.slug}.json`), JSON.stringify(cat));

      for (const shelf of cat.shelves) {
        const allItems = [
          ...shelf.items,
          ...(shelf.sub?.flatMap((s) => s.items) || []),
        ];
        for (const item of allItems) {
          if (item.t === "p") {
            let tags = playlistTags.get(item.id);
            if (!tags) {
              tags = new Set();
              playlistTags.set(item.id, tags);
            }
            tags.add(`${chip.type}:${chip.slug}`);
            if (!(item.id in rdclak5uy)) playlistSet.add(item.id);
          } else if (item.t === "a") {
            if (!(item.id in mpreb)) albumSet.add(item.id);
          }
        }
      }
    } catch (err) {
      console.warn(`[harvest] Failed category ${chip.slug}:`, err);
    }
  });
  console.log(`[harvest] Layer 2: wrote ${chips.length} mgr/*.json shelf manifests`);

  // 3. Crawl unseen RDCLAK5uy_ playlists until we have plenty of albums queued or time budget runs low
  //    (Playlists themselves don't write to D1 — we keep scanning until albumQueue can fill MAX_WRITES)
  const playlistQueue = [...playlistSet];
  const queuedPlaylists = new Set(playlistQueue);
  let fetchedPlaylists = 0;

  while (
    playlistQueue.length > 0 &&
    albumSet.size < Math.ceil(MAX_WRITES / 15) &&
    hasTime()
  ) {
    const batch = playlistQueue.splice(0, CONCURRENCY);
    await mapPool(batch, CONCURRENCY, async (pid) => {
      try {
        const pl = await fetchPlaylist(pid);
        fetchedPlaylists++;
        const tags = [...(playlistTags.get(pid) || [])];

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
              albumSet.add(t.albumId);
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
        playlistTags.delete(pid);

        // Enqueue 1-hop related RDCLAK5uy_ playlists for future runs
        for (const rel of pl.relatedPlaylistIds) {
          if (!(rel in rdclak5uy) && !queuedPlaylists.has(rel)) {
            queuedPlaylists.add(rel);
            playlistQueue.push(rel);
          }
        }
      } catch (err) {
        console.warn(`[harvest] Failed playlist ${pid}:`, err);
      }
    });
  }

  console.log(
    `[harvest] Fetched ${fetchedPlaylists} new playlists (remaining pl backlog: ${playlistQueue.length}); album backlog: ${albumSet.size}`,
  );

  // 4. Fetch unseen MPREb_ albums + OLAK5uy_ pure ATV lists until MAX_WRITES (or runtime buffer)
  const albumQueue = [...albumSet];
  let fetchedAlbums = 0;
  let newOmvLinks = 0;
  let hitWriteCap = false;

  while (
    albumQueue.length > 0 &&
    totalDeltaWrites() < MAX_WRITES &&
    hasTime()
  ) {
    // Keep batch tight near the write cap so we don't overshoot significantly
    const remainingBudget = MAX_WRITES - totalDeltaWrites();
    if (remainingBudget <= 20) {
      hitWriteCap = true;
      break;
    }
    const batchSize = Math.min(
      CONCURRENCY,
      Math.max(1, Math.floor(remainingBudget / 25)),
    );
    const batch = albumQueue.splice(0, batchSize);

    await mapPool(batch, CONCURRENCY, async (albumId) => {
      if (albumId in mpreb || totalDeltaWrites() >= MAX_WRITES) return;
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
        }

        // Deterministic OMV -> (mprebId, pos) bridge when contents[i] !== atvTracks[i]
        const pairLen = Math.min(album.contentTracks.length, atvTracks.length);
        for (let i = 0; i < pairLen; i++) {
          const raw = album.contentTracks[i];
          const atv = atvTracks[i];
          if (raw.id !== atv.id && !(raw.id in omvMap) && !deltaOmvIds.has(raw.id)) {
            omvMap[raw.id] = [album.id, i];
            deltaOmvIds.add(raw.id);
            delta.omv_map.push([raw.id, album.id, i]);
            newOmvLinks++;
          }
        }

        atvTracks.forEach((t, pos) => {
          const rec: StoredTrack = {
            n: t.title,
            au: t.author || album.author || undefined,
            ai: t.authorId || album.authorId,
            al: album.id,
            p: pos,
            d: t.durationSec,
          };
          songs[t.id] = rec;
          if (!deltaSongIds.has(t.id)) {
            deltaSongIds.add(t.id);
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

        if (!deltaAlbumIds.has(album.id)) {
          deltaAlbumIds.add(album.id);
          delta.albums.push({
            id: album.id,
            olak_id: album.olakId,
            name: album.name,
            author: album.author,
            author_id: album.authorId,
            year: album.year,
            img: album.img,
          });
        }
      } catch (err) {
        console.warn(`[harvest] Failed album ${albumId}:`, err);
      }
    });
  }

  if (totalDeltaWrites() >= MAX_WRITES) hitWriteCap = true;

  // 5. Purify all RDCLAK5uy_ playlists using the updated omv_map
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

  // 6. Save persistent frontier queue for tomorrow's run
  const savedTags: Record<string, string[]> = {};
  for (const pid of playlistQueue) {
    const tags = playlistTags.get(pid);
    if (tags?.size) savedTags[pid] = [...tags];
  }
  const nextQueue: FrontierQueue = {
    playlists: playlistQueue,
    albums: albumQueue,
    playlistTags: savedTags,
  };

  // 7. Write sharded outputs + release assets + delta
  writeShards("mpreb", mpreb);
  writeShards("olak5uy", olak5uy);
  writeShards("rdclak5uy", rdclak5uy);
  writeShards("omv_map", omvMap);
  writeFileSync(join(OUT_DIR, "queue.json"), JSON.stringify(nextQueue));
  writeFileSync(join(OUT_DIR, "songs.json"), JSON.stringify(songs));
  writeFileSync(join(OUT_DIR, "videos.json"), JSON.stringify(videos));
  writeFileSync(join(OUT_DIR, "delta.json"), JSON.stringify(delta));

  const state = {
    startedAt,
    finishedAt: new Date().toISOString(),
    hitWriteCap,
    maxWrites: MAX_WRITES,
    newPlaylists: fetchedPlaylists,
    newAlbums: fetchedAlbums,
    newOmvLinks,
    purifiedRefs: purifiedCount,
    backlog: {
      playlists: nextQueue.playlists.length,
      albums: nextQueue.albums.length,
    },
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
      totalWrites: totalDeltaWrites(),
    },
  };
  writeFileSync(join(OUT_DIR, "state.json"), JSON.stringify(state, null, 2));
  console.log("[harvest] Done:", JSON.stringify(state));
}

main().catch((err) => {
  console.error("[harvest] Fatal:", err);
  process.exit(1);
});
