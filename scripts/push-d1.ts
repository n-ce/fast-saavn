// Pushes out/delta.json in bounded chunks to the Cloudflare Worker POST /api/ingest endpoint.
// Enforces a hard safety cap under D1's 100k row writes/day free-tier limit.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

interface DeltaPayload {
  albums: Array<Record<string, unknown>>;
  songs: Array<Record<string, unknown>>;
  omv_map: Array<[string, string, number]>;
}

const OUT_DIR = process.argv[2] || "out";
const INGEST_URL = process.env.CF_INGEST_URL?.trim();
const INGEST_SECRET = process.env.INGEST_SECRET?.trim();
const MAX_WRITES = Number(process.env.MAX_D1_WRITES || "70000");
const CHUNK_SIZE = 200;

async function postChunk(url: string, body: DeltaPayload): Promise<void> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (INGEST_SECRET) headers["X-Ingest-Key"] = INGEST_SECRET;

  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Ingest failed HTTP ${res.status}: ${await res.text()}`);
  }
}

async function main() {
  const deltaPath = join(OUT_DIR, "delta.json");
  if (!existsSync(deltaPath)) {
    console.log("[push-d1] No delta.json found, skipping.");
    return;
  }

  const delta = JSON.parse(readFileSync(deltaPath, "utf8")) as DeltaPayload;
  const totalRows =
    delta.albums.length + delta.songs.length + delta.omv_map.length;
  // Weighted estimate accounting for D1 secondary index writes (albums≈2, songs≈2, omv_map≈1)
  const estWrites =
    delta.albums.length * 2 + delta.songs.length * 2 + delta.omv_map.length;
  console.log(
    `[push-d1] Delta summary: albums=${delta.albums.length}, songs=${delta.songs.length}, omv_map=${delta.omv_map.length} (rows=${totalRows}, estWrites=${estWrites}, cap=${MAX_WRITES})`,
  );

  if (totalRows === 0) {
    console.log("[push-d1] Empty delta, nothing to push.");
    return;
  }

  if (estWrites > MAX_WRITES) {
    throw new Error(
      `Estimated D1 writes ${estWrites} exceeds MAX_D1_WRITES safety cap (${MAX_WRITES}). Aborting to protect D1 quota.`,
    );
  }

  if (!INGEST_URL) {
    console.log("[push-d1] CF_INGEST_URL not set — dry-run only.");
    return;
  }

  const endpoint = `${INGEST_URL.replace(/\/+$/, "")}/api/ingest`;
  let pushed = 0;

  const sendAll = async <T>(
    label: string,
    rows: T[],
    wrap: (slice: T[]) => DeltaPayload,
  ) => {
    for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
      const slice = rows.slice(i, i + CHUNK_SIZE);
      await postChunk(endpoint, wrap(slice));
      pushed += slice.length;
      if (pushed % 2000 < CHUNK_SIZE || i + CHUNK_SIZE >= rows.length) {
        console.log(`[push-d1] ${label}: ${Math.min(i + CHUNK_SIZE, rows.length)}/${rows.length} (total ${pushed}/${totalRows})`);
      }
    }
  };

  await sendAll("albums", delta.albums, (slice) => ({
    albums: slice,
    songs: [],
    omv_map: [],
  }));
  await sendAll("songs", delta.songs, (slice) => ({
    albums: [],
    songs: slice,
    omv_map: [],
  }));
  await sendAll("omv_map", delta.omv_map, (slice) => ({
    albums: [],
    songs: [],
    omv_map: slice,
  }));

  console.log(`[push-d1] Successfully pushed ${pushed} delta rows.`);
}

main().catch((err) => {
  console.error("[push-d1] Fatal:", err);
  process.exit(1);
});
