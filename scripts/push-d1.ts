// Pushes out/delta.json in bounded chunks to the Cloudflare Worker POST /api/ingest endpoint.
// Respects D1 batch limits and skips cleanly when CF_INGEST_URL is unset.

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
  const total =
    delta.albums.length + delta.songs.length + delta.omv_map.length;
  console.log(
    `[push-d1] Delta summary: albums=${delta.albums.length}, songs=${delta.songs.length}, omv_map=${delta.omv_map.length}`,
  );

  if (total === 0) {
    console.log("[push-d1] Empty delta, nothing to push.");
    return;
  }

  if (!INGEST_URL) {
    console.log("[push-d1] CF_INGEST_URL not set — dry-run only.");
    return;
  }

  const endpoint = `${INGEST_URL.replace(/\/+$/, "")}/api/ingest`;

  for (let i = 0; i < delta.albums.length; i += CHUNK_SIZE) {
    await postChunk(endpoint, {
      albums: delta.albums.slice(i, i + CHUNK_SIZE),
      songs: [],
      omv_map: [],
    });
  }
  for (let i = 0; i < delta.songs.length; i += CHUNK_SIZE) {
    await postChunk(endpoint, {
      albums: [],
      songs: delta.songs.slice(i, i + CHUNK_SIZE),
      omv_map: [],
    });
  }
  for (let i = 0; i < delta.omv_map.length; i += CHUNK_SIZE) {
    await postChunk(endpoint, {
      albums: [],
      songs: [],
      omv_map: delta.omv_map.slice(i, i + CHUNK_SIZE),
    });
  }

  console.log(`[push-d1] Successfully pushed ${total} delta rows.`);
}

main().catch((err) => {
  console.error("[push-d1] Fatal:", err);
  process.exit(1);
});
