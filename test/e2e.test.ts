import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import vercelApi from "../api/index";
import cfWorker, { type Env } from "../cf/worker";

/** Minimal D1-compatible shim over bun:sqlite for local end-to-end testing. */
function createSqliteD1(schemaSql: string) {
  const db = new Database(":memory:");
  db.exec(schemaSql);

  const makeStmt = (query: string, params: unknown[] = []) => ({
    bind(...values: unknown[]) {
      return makeStmt(query, values);
    },
    async first<T>() {
      return (db.query(query).get(...(params as any[])) as T | null) ?? null;
    },
    async all<T>() {
      return { results: db.query(query).all(...(params as any[])) as T[] };
    },
    async run() {
      db.query(query).run(...(params as any[]));
      return { success: true };
    },
    _execSync() {
      db.query(query).run(...(params as any[]));
    },
  });

  return {
    prepare(query: string) {
      return makeStmt(query);
    },
    async batch(statements: any[]) {
      const tx = db.transaction(() => {
        for (const s of statements) s._execSync();
      });
      tx();
      return [];
    },
  };
}

describe("Vercel bom1 API (api/index.ts)", () => {
  test("GET /health returns bom1 ok", async () => {
    const res = await vercelApi.fetch(new Request("http://localhost/health"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, region: "bom1" });
  });

  test("POST /api/map maps After Hours accurately into lean tuples", async () => {
    const req = new Request("http://localhost/api/map", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "After Hours",
        author: "The Weeknd",
        year: "2020",
        tracks: [
          ["i8r4zJC1i70", "Alone Again", 251],
          ["r-xaK0LWTZ4", "Too Late", 240],
          ["4NRXx6U8ABQ", "Blinding Lights", 200],
        ],
      }),
    });

    const res = await vercelApi.fetch(req);
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.a).toBe("19531208");
    expect(data.l).toBe("en");
    expect(data.t.i8r4zJC1i70[0]).toBe("kOsDBafO");
    expect(data.t.i8r4zJC1i70[1]).toContain("/");
    expect(data.t.r_xaK0LWTZ4).toBeUndefined();
    expect(data.t["r-xaK0LWTZ4"][0]).toBe("XAyOsgV7");
  });

  test("POST /api/map returns 404 for missing album (L'Absence)", async () => {
    const req = new Request("http://localhost/api/map", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "L'Absence",
        author: "Passage",
        year: "2025",
        tracks: [["fake0000001", "Track 1", 200]],
      }),
    });

    const res = await vercelApi.fetch(req);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ s: null });
  });

  test("GET /api/refresh?sid=kOsDBafO resolves fresh mediaStem", async () => {
    const res = await vercelApi.fetch(
      new Request("http://localhost/api/refresh?sid=kOsDBafO"),
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.id).toBe("kOsDBafO");
    expect(typeof data.m).toBe("string");
    expect(data.m.length).toBeGreaterThan(10);
  });
});

describe("CF Worker + D1 API (cf/worker.ts)", () => {
  test("ingest -> albumid lazy-map -> single id -> OMV bridge", async () => {
    const schemaSql = readFileSync(
      new URL("../cf/schema.sql", import.meta.url),
      "utf8",
    );
    const d1 = createSqliteD1(schemaSql);
    let vercelCalls = 0;

    // Intercept fetch only for our fake local Vercel origin -> route directly to vercelApi
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith("https://fast-saavn-test.local")) {
        vercelCalls++;
        return vercelApi.fetch(
          new Request(urlStr.replace("https://fast-saavn-test.local", "http://localhost"), init),
        );
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const env: Env = {
        DB: d1 as any,
        SAAVN_MAP_URL: "https://fast-saavn-test.local",
      };

      // 1. Weekly GH Action delta ingest
      const ingestRes = await cfWorker.fetch(
        new Request("https://jsytm.test/api/ingest", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            albums: [
              {
                id: "MPREb_TH6Wut5eTMQ",
                olak_id: "OLAK5uy_fakeAfterHours",
                name: "After Hours",
                author: "The Weeknd",
                author_id: "UClYV6hHlupm_S_ObS1W-DYw",
                year: "2020",
              },
            ],
            songs: [
              { id: "i8r4zJC1i70", album_id: "MPREb_TH6Wut5eTMQ", pos: 0, title: "Alone Again", duration: 251 },
              { id: "r-xaK0LWTZ4", album_id: "MPREb_TH6Wut5eTMQ", pos: 1, title: "Too Late", duration: 240 },
            ],
            omv_map: [["OMV_TEST_01", "MPREb_TH6Wut5eTMQ", 0]],
          }),
        }),
        env,
      );
      expect(ingestRes.status).toBe(200);

      // 2. Album lookup triggers Vercel bom1 ONCE and persists into D1
      const albumRes = await cfWorker.fetch(
        new Request("https://jsytm.test/api?albumid=MPREb_TH6Wut5eTMQ"),
        env,
      );
      expect(albumRes.status).toBe(200);
      const albumData = (await albumRes.json()) as any;
      expect(albumData.sa).toBe("19531208");
      expect(albumData.t.length).toBe(2);
      expect(albumData.t[0].s[0]).toBe("kOsDBafO");
      expect(vercelCalls).toBe(1);

      // 3. Single track lookup serves straight from D1 (0 extra Vercel calls)
      const trackRes = await cfWorker.fetch(
        new Request("https://jsytm.test/api?id=i8r4zJC1i70"),
        env,
      );
      expect(trackRes.status).toBe(200);
      const trackData = (await trackRes.json()) as any;
      expect(trackData.n).toBe("Alone Again");
      expect(trackData.an).toBe("After Hours");
      expect(trackData.s[0]).toBe("kOsDBafO");
      expect(vercelCalls).toBe(1);

      // 4. OMV lookup bridges OMV -> (album_id, pos) -> ATV + Saavn tuple (0 extra Vercel calls)
      const omvRes = await cfWorker.fetch(
        new Request("https://jsytm.test/api?id=OMV_TEST_01"),
        env,
      );
      expect(omvRes.status).toBe(200);
      const omvData = (await omvRes.json()) as any;
      expect(omvData.i).toBe("i8r4zJC1i70");
      expect(omvData.omv).toBe("OMV_TEST_01");
      expect(omvData.s[0]).toBe("kOsDBafO");
      expect(vercelCalls).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
