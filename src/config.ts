import { resolve } from "path";

const e = process.env;

export const env = {
  PORT: parseInt(e.PORT || "3000", 10),
  CORS_ORIGINS: (e.CORS_ORIGIN || "http://localhost:5173").split(",").map(s => s.trim()),
  TRUST_PROXY: e.TRUST_PROXY === "true",
  RATE_LIMIT_WINDOW_MS: parseInt(e.RATE_LIMIT_WINDOW_MS || "60000", 10),
  RATE_LIMIT_MAX: parseInt(e.RATE_LIMIT_MAX || "45", 10),

  TILE_API_URL: e.TILE_API_URL || "https://bando.tphcm.gov.vn/service/gisp/tile/building",
  TILE_REFERER: e.TILE_REFERER || "https://bando.tphcm.gov.vn/",
  TILE_ORIGIN: e.TILE_ORIGIN || "https://bando.tphcm.gov.vn",
  TILE_FALLBACK_API_URL: e.TILE_FALLBACK_API_URL || "https://gis.hcm.edu.vn/martin/osm_buildings_3d",
  TILE_FALLBACK_REFERER: e.TILE_FALLBACK_REFERER || "https://gis.hcm.edu.vn/",
  TILE_FALLBACK_ORIGIN: e.TILE_FALLBACK_ORIGIN || "https://gis.hcm.edu.vn",

  // Use import.meta.dir to resolve relative to this file's location (src/config.ts)
  OUTPUT_DIR: resolve(import.meta.dir, e.OUTPUT_DIR || "../../output"),
  LOG_DIR: resolve(import.meta.dir, e.LOG_DIR || "../../logs"),

  ZOOM: parseInt(e.ZOOM || "16", 10),
  TILE_OVERLAP: parseInt(e.TILE_OVERLAP || "1", 10),
  CONCURRENCY: parseInt(e.CONCURRENCY || "1", 10),
  GLOBAL_TILE_CONCURRENCY: parseInt(e.GLOBAL_TILE_CONCURRENCY || "1", 10),
  WORKER_POOL_SIZE: parseInt(e.WORKER_POOL_SIZE || "1", 10),
  RETRY_DELAY_MS: parseInt(e.RETRY_DELAY_MS || "5000", 10),
  MAX_TILE_RETRIES: parseInt(e.MAX_TILE_RETRIES || "1", 10),
  RETRY_MAX_DELAY_MS: parseInt(e.RETRY_MAX_DELAY_MS || "60000", 10),
  TILE_REQUEST_TIMEOUT_MS: parseInt(e.TILE_REQUEST_TIMEOUT_MS || "30000", 10),

  // Performance tuning
  TILE_SLEEP_MS: parseInt(e.TILE_SLEEP_MS || "1000", 10),
  TILE_BATCH_SIZE: parseInt(e.TILE_BATCH_SIZE || "200", 10),

  LAYER_NAME: e.LAYER_NAME || "region_building3d_index",

  // Redis
  REDIS_ENABLED: e.REDIS_ENABLED === "true",
  REDIS_URL: e.REDIS_URL || "redis://localhost:6379",

  // Data retention
  MAX_FILE_AGE_HOURS: parseInt(e.MAX_FILE_AGE_HOURS || "24", 10),

  // Bundle limits
  MAX_BUNDLE_IDS: parseInt(e.MAX_BUNDLE_IDS || "50", 10),
  MAX_BUNDLE_BYTES: parseInt(e.MAX_BUNDLE_BYTES || "3800000000", 10),
} as const;

export const ENABLE_CLEANUP = (e.ENABLE_CLEANUP === "true") || (e.NODE_ENV === "production");
