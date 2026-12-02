/**
 * Download worker — runs in its own Bun thread via `new Worker()`.
 *
 * Receives: { districtKey, zoom, overlap, geojson, outputDir, concurrency, apiUrl, referer, origin, retryDelay, sleepMs, batchSize }
 * Posts back: ProgressInfo messages and a final DownloadOutput | null.
 */

declare var self: Worker;

import { existsSync, mkdirSync, unlinkSync, appendFileSync } from "fs";
import { join } from "path";
import { log } from "../utils/logger";
import { MBTilesWriter } from "../utils/mbtiles";
import { DISTRICTS, getTilesForDistrict } from "../utils/districts";
import { fetchTileWithRetry } from "../utils/fetch-tile";
import { getVNDateParts } from "../utils/date";
import type { WorkerInput, TileResult, DownloadOutput } from "../types/worker";

function tileToLonLat(z: number, x: number, y: number): [number, number, number, number] {
  const n = 2 ** z;
  const lonMin = (x / n) * 360 - 180;
  const lonMax = ((x + 1) / n) * 360 - 180;
  const latMaxRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n)));
  const latMinRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 1)) / n)));
  return [lonMin, latMinRad * 180 / Math.PI, lonMax, latMaxRad * 180 / Math.PI];
}

type GeoJsonPolygon = { type: "Polygon"; coordinates: number[][][] };
type GeoJsonMultiPolygon = { type: "MultiPolygon"; coordinates: number[][][][] };
type GeoJsonGeometry = GeoJsonPolygon | GeoJsonMultiPolygon;
type FeatureProps = Record<string, string | number | boolean | null>;

function computeCentroid(geometry: GeoJsonGeometry): [number, number] | null {
  try {
    let ring: number[][];
    if (geometry.type === "Polygon") ring = geometry.coordinates[0];
    else if (geometry.type === "MultiPolygon") ring = geometry.coordinates[0][0];
    else return null;
    let cx = 0, cy = 0;
    for (const [x, y] of ring) { cx += x; cy += y; }
    return [cx / ring.length, cy / ring.length];
  } catch { return null; }
}

let cancelled = false;

// listen for cancel messages
type CancelMessage = { type: "cancel" };
type WorkerMessage = (WorkerInput & { LOG_DIR?: string; LOG_FILE?: string }) | CancelMessage;
type WorkerResultMessage = { type: "result"; data: DownloadOutput | null; reason?: string };

self.addEventListener("message", (e: MessageEvent<WorkerMessage>) => {
  if ("type" in e.data && e.data.type === "cancel") {
    cancelled = true;
  }
});

// ── Per-job log helper ──
function createJobLog(logDir: string, districtKey: string): (msg: string) => void {
  const { timestamp } = getVNDateParts();
  if (!existsSync(logDir)) mkdirSync(logDir, { recursive: true });
  const logFile = join(logDir, `download_${districtKey}_${timestamp}.log`);
  return (msg: string) => {
    const { date: d, time: t } = getVNDateParts();
    const line = `[${d} ${t}] ${msg}`;
    try { appendFileSync(logFile, line + "\n"); } catch { }
  };
}

// Patch: Accept LOG_DIR/LOG_FILE from message and set process.env before importing logger
self.onmessage = async (event: MessageEvent<WorkerMessage>) => {
  if ("type" in event.data && event.data.type === "cancel") { cancelled = true; return; }
  const payload = event.data as WorkerInput & { LOG_DIR?: string; LOG_FILE?: string };
  if (payload.LOG_DIR) {
    process.env.LOG_DIR = payload.LOG_DIR;
  }
  if (payload.LOG_FILE) {
    process.env.LOG_FILE = payload.LOG_FILE;
  }

  const { districtKey, zoom, overlap, geojson, outputDir, concurrency, apiUrl, referer, origin,
    fallbackApiUrl, fallbackReferer, fallbackOrigin, retryDelay,
    maxTileRetries = 1, retryMaxDelay = 60000, requestTimeout = 30000,
    sleepMs = 10, batchSize = 1000 } = payload;

  const d = DISTRICTS[districtKey];
  if (!d) {
    const result: WorkerResultMessage = { type: "result", data: null, reason: `Invalid district key: ${districtKey}` };
    self.postMessage(result);
    return;
  }

  // Create per-job log
  const logDir = payload.LOG_DIR || "./logs";
  const jobLog = createJobLog(logDir, districtKey);
  jobLog(`Download started: ${districtKey} (${d.name})`);
  jobLog(`Config: zoom=${zoom} overlap=${overlap} geojson=${geojson} concurrency=${concurrency} sleepMs=${sleepMs} batchSize=${batchSize} maxRetries=${maxTileRetries}`);
  jobLog(`Tile sources: primary=${apiUrl}; fallback=${fallbackApiUrl || "disabled"}`);
  log("INFO", `Worker start: district=${districtKey}`);

  const headers: Record<string, string> = {
    "User-Agent": "Mozilla/5.0",
    "Accept": "*/*",
    "Accept-Language": "en-US,en;q=0.9,vi;q=0.8",
    "Cache-Control": "no-cache",
    "Pragma": "no-cache",
    Referer: referer,
    Origin: origin,
  };

  const { tiles } = getTilesForDistrict(districtKey, zoom, overlap);
  const t0 = performance.now();
  const total = tiles.length;
  let idx = 0, done = 0, ok = 0, fail = 0;

  jobLog(`Tiles to fetch: ${total}`);

  const send = (phase: string) => {
    self.postMessage({ type: "progress", data: { done, total, ok, fail, phase, district: districtKey } });
  };
  send("downloading");

  if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });
  const { timestamp } = getVNDateParts();
  const uuid = crypto.randomUUID();
  const mbtilesPath = join(outputDir, `hcm_${districtKey}_${timestamp}_${uuid}.mbtiles`);

  let writer: MBTilesWriter;
  try {
    writer = new MBTilesWriter(mbtilesPath, {
      name: `HCMC ${d.name} Buildings`,
      description: `Building tiles for ${d.name}`,
      format: "pbf",
      type: "overlay",
      bounds: d.bbox.join(","),
      center: `${(d.bbox[0] + d.bbox[2]) / 2},${(d.bbox[1] + d.bbox[3]) / 2},${zoom}`,
      minzoom: String(zoom),
      maxzoom: String(zoom),
      json: JSON.stringify({
        vector_layers: [{
          id: "region_building3d_index", description: `${d.name} buildings`,
          fields: { height: "Number", base_height: "Number", landmark: "String", madoituong: "String" }
        }, {
          id: "osm_buildings_3d", description: `${d.name} fallback OSM buildings`,
          fields: { height: "Number", min_height: "Number", building: "String" }
        }],
      }),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    jobLog(`MBTiles init failed: ${message}`);
    log("ERROR", `MBTiles init failed: district=${districtKey}: ${message}`);
    const result: WorkerResultMessage = {
      type: "result",
      data: null,
      reason: `Cannot create output file (permission/path): ${message}`,
    };
    self.postMessage(result);
    return;
  }

  let VectorTileCtor: typeof import("@mapbox/vector-tile").VectorTile | null = null;
  let PbfCtor: typeof import("pbf").default | null = null;
  const features: { type: "Feature"; geometry: GeoJsonGeometry; properties: FeatureProps }[] = [];
  if (geojson) {
    const { VectorTile } = await import("@mapbox/vector-tile");
    const Pbf = (await import("pbf")).default;
    VectorTileCtor = VectorTile;
    PbfCtor = Pbf;
  }

  const batch: TileResult[] = [];
  const fetchStats = {
    networkErrors: 0,
    notFound: 0,
    retries: 0,
    statusCounts: {} as Record<string, number>,
    lastStatus: 0,
    failedSamples: [] as string[],
    primaryOk: 0,
    primaryNoBuildingFeatures: 0,
    fallbackTried: 0,
    fallbackOk: 0,
    fallbackNoBuildingFeatures: 0,
    primaryDisabled: false,
    fallbackDisabled: false,
  };
  const sourceHealth = {
    primary: { disabled: false, transientFailures: 0 },
    fallback: { disabled: false, transientFailures: 0 },
  };
  let sentWritingPhase = false;
  let writeQueue = Promise.resolve();

  function flushBatch() {
    if (batch.length === 0) return;
    if (!sentWritingPhase) {
      sentWritingPhase = true;
      send("writing_mbtiles");
    }
    const toWrite = batch.splice(0, batch.length);
    writeQueue = writeQueue.then(() => {
      writer.writeBatch(toWrite);
    });
  }

  async function fetchFromSource(
    source: "primary" | "fallback",
    sourceUrl: string,
    sourceReferer: string,
    sourceOrigin: string,
    z: number,
    x: number,
    y: number,
  ): Promise<{ data: Uint8Array; source: "primary" | "fallback"; hasBuildingFeatures: boolean } | null> {
    const url = `${sourceUrl}/${z}/${x}/${y}`;
    const sourceHeaders = { ...headers, Referer: sourceReferer, Origin: sourceOrigin };
    const result = await fetchTileWithRetry(url, sourceHeaders, {
      maxRetries: maxTileRetries,
      baseDelayMs: retryDelay,
      maxDelayMs: retryMaxDelay,
      requestTimeoutMs: requestTimeout,
    });
    fetchStats.retries += result.retries;
    fetchStats.networkErrors += result.networkFailures;
    for (const status of result.httpErrors) {
      const code = String(status);
      fetchStats.statusCounts[code] = (fetchStats.statusCounts[code] || 0) + 1;
    }
    if (result.data) {
      sourceHealth[source].transientFailures = 0;
      let hasBuildingFeatures = true;
      if (geojson && VectorTileCtor && PbfCtor) {
        try {
          const decoded = new VectorTileCtor(new PbfCtor(result.data));
          hasBuildingFeatures = Object.entries(decoded.layers).some(([name, layer]) =>
            name.toLowerCase().includes("building") && layer.length > 0
          );
        } catch {
          hasBuildingFeatures = false;
        }
      }
      if (source === "primary") {
        fetchStats.primaryOk++;
        if (!hasBuildingFeatures) fetchStats.primaryNoBuildingFeatures++;
      } else {
        fetchStats.fallbackOk++;
        if (!hasBuildingFeatures) fetchStats.fallbackNoBuildingFeatures++;
      }
      return { data: result.data, source, hasBuildingFeatures };
    }

    if (result.status === 404) {
      fetchStats.notFound++;
    } else if (result.status !== null) {
      if (result.status !== 204) fetchStats.lastStatus = result.status;
      const code = String(result.status);
      if (fetchStats.failedSamples.length < 10) fetchStats.failedSamples.push(`${source} ${z}/${x}/${y}: HTTP ${code}`);
    } else {
      if (fetchStats.failedSamples.length < 10) fetchStats.failedSamples.push(`${source} ${z}/${x}/${y}: ${result.error || "network error"}`);
    }

    const transientFailure = result.status === null || result.status === 408 || result.status === 425 || result.status >= 500;
    if (result.status === 403 || result.status === 429) {
      sourceHealth[source].disabled = true;
    } else if (transientFailure) {
      sourceHealth[source].transientFailures++;
      if (sourceHealth[source].transientFailures >= 3) sourceHealth[source].disabled = true;
    }
    if (sourceHealth[source].disabled) {
      if (source === "primary") fetchStats.primaryDisabled = true;
      else fetchStats.fallbackDisabled = true;
      jobLog(`Source disabled for this job after repeated failures: ${source}, status=${result.status ?? "network"}`);
    }
    return null;
  }

  async function fetchTile(z: number, x: number, y: number) {
    const primaryWasEnabled = !sourceHealth.primary.disabled;
    const primary = primaryWasEnabled
      ? await fetchFromSource("primary", apiUrl, referer, origin, z, x, y)
      : null;
    if (primary?.hasBuildingFeatures || !fallbackApiUrl) return primary;

    // Keep the fallback request paced too; only try it when the primary did not return a tile.
    if (sourceHealth.fallback.disabled) return primary;
    if (primaryWasEnabled && sleepMs > 0) await Bun.sleep(sleepMs);
    fetchStats.fallbackTried++;
    const fallback = await fetchFromSource("fallback", fallbackApiUrl, fallbackReferer, fallbackOrigin, z, x, y);
    return fallback?.hasBuildingFeatures ? fallback : primary ?? fallback;
  }

  async function worker() {
    while (true) {
      if (cancelled) break;
      const i = idx++;
      if (i >= total) break;
      const [z, x, y] = tiles[i];
      const tileResult = await fetchTile(z, x, y);
      if (cancelled) break;
      if (tileResult) {
        const { data, source } = tileResult;
        if (geojson && VectorTileCtor && PbfCtor) {
          const [tileW, tileS, tileE, tileN] = tileToLonLat(z, x, y);
          const tile = new VectorTileCtor(new PbfCtor(data));
          for (const ln of Object.keys(tile.layers)) {
            const layer = tile.layers[ln];
            if (!ln.toLowerCase().includes("building")) continue;
            for (let j = 0; j < layer.length; j++) {
              const gj = layer.feature(j).toGeoJSON(x, y, z) as { geometry: { type: string; coordinates: number[][][] | number[][][][] }; properties: FeatureProps };
              if (gj.geometry.type !== "Polygon" && gj.geometry.type !== "MultiPolygon") continue;
              const c = computeCentroid(gj.geometry as GeoJsonGeometry);
              if (!c) continue;
              if (c[0] < tileW || c[0] >= tileE || c[1] < tileS || c[1] >= tileN) continue;
              features.push({
                type: "Feature",
                geometry: gj.geometry as GeoJsonGeometry,
                properties: { ...gj.properties, _tile_source: source },
              });
            }
          }
        }
        batch.push({ z, x, y, data });
        ok++;
        if (batch.length >= batchSize) flushBatch();
      } else { fail++; }
      done++;
      if (done % 2 === 0) send("downloading");
      if (sleepMs > 0) await Bun.sleep(sleepMs + Math.random() * (sleepMs * 0.3));
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  send("downloading");
  jobLog(`Fetch status: ok=${ok}, primaryOk=${fetchStats.primaryOk}, primaryNoBuildings=${fetchStats.primaryNoBuildingFeatures}, fallbackTried=${fetchStats.fallbackTried}, fallbackOk=${fetchStats.fallbackOk}, fallbackNoBuildings=${fetchStats.fallbackNoBuildingFeatures}, primaryDisabled=${fetchStats.primaryDisabled}, fallbackDisabled=${fetchStats.fallbackDisabled}, notFound404=${fetchStats.notFound}, http=${JSON.stringify(fetchStats.statusCounts)}, retries=${fetchStats.retries}, networkErrors=${fetchStats.networkErrors}`);
  if (fetchStats.failedSamples.length) jobLog(`Failed tile samples: ${fetchStats.failedSamples.join(" | ")}`);

  flushBatch();
  await writeQueue;

  if (cancelled) {
    jobLog(`Cancelled early. ok=${ok} fail=${fail}`);
    log("INFO", `Worker cancelled early: ${districtKey}`);
    try { writer.close(); } catch { }
    try { unlinkSync(mbtilesPath); } catch { }
    const result: WorkerResultMessage = { type: "result", data: null, reason: "Cancelled" };
    self.postMessage(result);
    return;
  }

  if (ok === 0) {
    const reason = fetchStats.lastStatus
      ? `Upstream returned HTTP ${fetchStats.lastStatus} after retries.`
      : fetchStats.networkErrors > 0
        ? "Network error reaching upstream tile server after retries."
        : "No tiles returned by upstream (404 tiles are treated as empty).";
    jobLog(`No tiles fetched. fail=${fail}. ${reason}`);
    try { writer.close(); } catch { }
    try { unlinkSync(mbtilesPath); } catch { }
    const result: WorkerResultMessage = {
      type: "result",
      data: null,
      reason,
    };
    self.postMessage(result);
    return;
  }

  writer.close();

  const elapsed = (performance.now() - t0) / 1000;
  const sizeMB = (Bun.file(mbtilesPath).size / 1048576).toFixed(1);

  const output: DownloadOutput = {
    mbtilesPath,
    tileCount: writer.count,
    elapsed,
    sizeMB,
  };

  // GeoJSON extraction
  if (geojson) {
    send("extracting_geojson");
    const gjPath = mbtilesPath.replace(".mbtiles", ".geojson");
    await Bun.write(gjPath, JSON.stringify({ type: "FeatureCollection", features }));
    output.featureCount = features.length;
    output.geojsonPath = gjPath;
    jobLog(`GeoJSON: ${features.length} features → ${gjPath}`);
  }

  // Write summary to per-job log
  jobLog(`--- SUMMARY ---`);
  jobLog(`District: ${districtKey} (${d.name})`);
  jobLog(`Tiles: ${ok} ok, ${fail} fail, ${total} total`);
  jobLog(`Output: ${mbtilesPath} (${sizeMB} MB)`);
  jobLog(`Elapsed: ${elapsed.toFixed(1)}s`);
  if (output.featureCount !== undefined) jobLog(`GeoJSON features: ${output.featureCount}`);
  jobLog(`--- END ---`);

  log("INFO", `Worker done: ${districtKey} tiles=${output.tileCount} sizeMB=${output.sizeMB}`);
  self.postMessage({ type: "result", data: output });
};
