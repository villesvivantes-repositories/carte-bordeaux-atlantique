import { relations } from 'drizzle-orm';
import {
  boolean,
  doublePrecision,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  createdAt: timestamp('created_at').defaultNow(),
});

export const appSettings = pgTable('app_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: timestamp('updated_at').defaultNow(),
});

export const tiles = pgTable('tiles', {
  key: text('key').primaryKey(),
  tileId: text('tile_id').notNull(),
  sectorId: text('sector_id').notNull(),
  centerE: integer('center_e').notNull(),
  centerN: integer('center_n').notNull(),
  centerLon: doublePrecision('center_lon').notNull(),
  centerLat: doublePrecision('center_lat').notNull(),
  projectedSpanM: integer('projected_span_m').notNull(),
  overlapStepM: integer('overlap_step_m'),
  panoramaxUsedCount: integer('panoramax_used_count'),
  view: text('view').notNull(),
  variantId: text('variant_id').notNull(),
  daProfileId: text('da_profile_id').notNull(),
  engine: text('engine').notNull(),
  resolutionPx: integer('resolution_px').notNull(),
  sha256: text('sha256').notNull(),
  costUsd: doublePrecision('cost_usd').notNull().default(0),
  label: text('label'),
  projectNotes: text('project_notes'),
  filename: text('filename').notNull(),
  mimeType: text('mime_type').notNull().default('image/jpeg'),
  imageBase64: text('image_base64').notNull(),
  archived: boolean('archived').notNull().default(false),
  userId: integer('user_id').references(() => users.id),
  generatedAt: text('generated_at').notNull(),
  updatedAt: timestamp('updated_at').defaultNow(),
});

export const mosaicCache = pgTable('mosaic_cache', {
  fingerprint: text('fingerprint').primaryKey(),
  view: text('view').notNull(),
  manifestJson: text('manifest_json').notNull(),
  createdAt: timestamp('created_at').defaultNow(),
});

export const mosaicClusterFiles = pgTable('mosaic_cluster_files', {
  id: text('id').primaryKey(),
  fingerprint: text('fingerprint')
    .notNull()
    .references(() => mosaicCache.fingerprint, { onDelete: 'cascade' }),
  fileName: text('file_name').notNull(),
  mimeType: text('mime_type').notNull().default('image/jpeg'),
  imageBase64: text('image_base64').notNull(),
});

export const usersRelations = relations(users, ({ many }) => ({
  tiles: many(tiles),
}));

export const tilesRelations = relations(tiles, ({ one }) => ({
  author: one(users, {
    fields: [tiles.userId],
    references: [users.id],
  }),
}));

export const mosaicCacheRelations = relations(mosaicCache, ({ many }) => ({
  clusterFiles: many(mosaicClusterFiles),
}));

export const mosaicClusterFilesRelations = relations(mosaicClusterFiles, ({ one }) => ({
  mosaic: one(mosaicCache, {
    fields: [mosaicClusterFiles.fingerprint],
    references: [mosaicCache.fingerprint],
  }),
}));

export const bgJobs = pgTable('bg_jobs', {
  id: text('id').primaryKey(),
  userId: integer('user_id')
    .notNull()
    .references(() => users.id),
  name: text('name').notNull(),
  mode: text('mode').notNull().default('prerendered'), // 'prerendered' | 'zone-colab'
  status: text('status').notNull().default('staging'), // 'staging' | 'needs_render' | 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled'
  sectorId: text('sector_id').notNull().default('emprise-1-lege'),
  daProfileId: text('da_profile_id').notNull().default('ligne-claire-gironde-master'),
  model: text('model').notNull().default('gemini-nano-banana-2.1'),
  overlapStepM: integer('overlap_step_m').notNull().default(208),
  usePanoramaxMaterials: boolean('use_panoramax_materials').notNull().default(true),
  customPromptDirective: text('custom_prompt_directive'),
  overwriteExisting: boolean('overwrite_existing').notNull().default(false),
  planJson: text('plan_json'),
  totalItems: integer('total_items').notNull().default(0),
  renderedItems: integer('rendered_items').notNull().default(0),
  completedItems: integer('completed_items').notNull().default(0),
  failedItems: integer('failed_items').notNull().default(0),
  publishedTiles: integer('published_tiles').notNull().default(0),
  totalCostUsd: doublePrecision('total_cost_usd').notNull().default(0),
  lastError: text('last_error'),
  lastWorkerHeartbeatAt: timestamp('last_worker_heartbeat_at'),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
});

export const bgJobItems = pgTable('bg_job_items', {
  id: text('id').primaryKey(),
  jobId: text('job_id')
    .notNull()
    .references(() => bgJobs.id, { onDelete: 'cascade' }),
  orderIndex: integer('order_index').notNull(),
  blockKey: text('block_key').notNull(),
  view: text('view').notNull(),
  mode: text('mode').notNull().default('2k'), // '2k' | '1k' | 'water-only'
  status: text('status').notNull().default('pending'), // 'pending' | 'processing' | 'done' | 'failed' | 'skipped'
  attempts: integer('attempts').notNull().default(0),
  payloadJson: text('payload_json').notNull(),
  costUsd: doublePrecision('cost_usd').notNull().default(0),
  publishedCount: integer('published_count').notNull().default(0),
  errorMessage: text('error_message'),
  updatedAt: timestamp('updated_at').defaultNow(),
});

export const bgJobsRelations = relations(bgJobs, ({ one, many }) => ({
  owner: one(users, {
    fields: [bgJobs.userId],
    references: [users.id],
  }),
  items: many(bgJobItems),
}));

export const bgJobItemsRelations = relations(bgJobItems, ({ one }) => ({
  job: one(bgJobs, {
    fields: [bgJobItems.jobId],
    references: [bgJobs.id],
  }),
}));

