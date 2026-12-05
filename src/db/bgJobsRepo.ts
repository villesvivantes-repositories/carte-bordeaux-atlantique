import crypto from 'node:crypto';
import { and, asc, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { db, withDbRetry } from './index.ts';
import { appSettings, bgJobItems, bgJobs } from './schema.ts';
import type { MapOrientation } from '../shared/types.ts';

export interface BgJobQuadrantPayload {
  tileId: string;
  centerE: number;
  centerN: number;
  gridX: 0 | 1;
  gridY: 0 | 1;
  slot: 'NO' | 'NE' | 'SO' | 'SE';
  baseJpegB64: string;
  isPureWater: boolean;
  panoramaxUrls: string[];
}

export interface BgJobItemPayload {
  blockCenterE: number;
  blockCenterN: number;
  megaBaseJpegB64?: string;
  quadrants: BgJobQuadrantPayload[];
}

export interface BgJobSummary {
  id: string;
  name: string;
  mode: 'prerendered' | 'zone-colab';
  status: string;
  sectorId: string;
  daProfileId: string;
  model: string;
  overlapStepM: number;
  usePanoramaxMaterials: boolean;
  overwriteExisting: boolean;
  totalItems: number;
  renderedItems: number;
  completedItems: number;
  failedItems: number;
  publishedTiles: number;
  totalCostUsd: number;
  lastError: string | null;
  lastWorkerHeartbeatAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface WorkerTokenRecord {
  userId: number;
  hash: string;
  prefix: string;
  createdAt: string;
}

const WORKER_TOKEN_KEY_PREFIX = 'bg_worker_token_u_';

function hashWorkerToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export async function createOrRotateWorkerToken(
  userId: number,
): Promise<{ token: string; prefix: string; createdAt: string }> {
  const token = `cw_${crypto.randomBytes(28).toString('hex')}`;
  const hash = hashWorkerToken(token);
  const prefix = token.slice(0, 10);
  const createdAt = new Date().toISOString();
  const record: WorkerTokenRecord = { userId, hash, prefix, createdAt };
  const key = `${WORKER_TOKEN_KEY_PREFIX}${userId}`;

  await withDbRetry(
    () =>
      db
        .insert(appSettings)
        .values({ key, value: JSON.stringify(record), updatedAt: new Date() })
        .onConflictDoUpdate({
          target: appSettings.key,
          set: { value: JSON.stringify(record), updatedAt: new Date() },
        }),
    'createOrRotateWorkerToken',
  );

  return { token, prefix, createdAt };
}

export async function getWorkerTokenStatus(
  userId: number,
): Promise<{ active: boolean; prefix: string | null; createdAt: string | null }> {
  const key = `${WORKER_TOKEN_KEY_PREFIX}${userId}`;
  const rows = await withDbRetry(
    () => db.select().from(appSettings).where(eq(appSettings.key, key)).limit(1),
    'getWorkerTokenStatus',
  );
  if (!rows[0]) return { active: false, prefix: null, createdAt: null };
  try {
    const parsed = JSON.parse(rows[0].value) as WorkerTokenRecord;
    return { active: true, prefix: parsed.prefix, createdAt: parsed.createdAt };
  } catch {
    return { active: false, prefix: null, createdAt: null };
  }
}

export async function revokeWorkerToken(userId: number): Promise<void> {
  const key = `${WORKER_TOKEN_KEY_PREFIX}${userId}`;
  await withDbRetry(
    () => db.delete(appSettings).where(eq(appSettings.key, key)),
    'revokeWorkerToken',
  );
}

export async function verifyWorkerToken(token: string): Promise<{ userId: number } | null> {
  if (!token || token.length < 24 || token.length > 128) return null;
  const candidateBuf = Buffer.from(hashWorkerToken(token), 'hex');
  const rows = await withDbRetry(
    () =>
      db
        .select()
        .from(appSettings)
        .where(sql`${appSettings.key} LIKE ${`${WORKER_TOKEN_KEY_PREFIX}%`}`),
    'verifyWorkerToken',
  );
  for (const row of rows) {
    try {
      const rec = JSON.parse(row.value) as WorkerTokenRecord;
      const storedBuf = Buffer.from(rec.hash, 'hex');
      if (
        storedBuf.length === candidateBuf.length &&
        crypto.timingSafeEqual(storedBuf, candidateBuf)
      ) {
        return { userId: rec.userId };
      }
    } catch {
      // Ignore malformed row
    }
  }
  return null;
}

function toSummary(row: typeof bgJobs.$inferSelect): BgJobSummary {
  return {
    id: row.id,
    name: row.name,
    mode: row.mode === 'zone-colab' ? 'zone-colab' : 'prerendered',
    status: row.status,
    sectorId: row.sectorId,
    daProfileId: row.daProfileId,
    model: row.model,
    overlapStepM: row.overlapStepM,
    usePanoramaxMaterials: row.usePanoramaxMaterials,
    overwriteExisting: row.overwriteExisting,
    totalItems: row.totalItems,
    renderedItems: row.renderedItems,
    completedItems: row.completedItems,
    failedItems: row.failedItems,
    publishedTiles: row.publishedTiles,
    totalCostUsd: Number((row.totalCostUsd || 0).toFixed(4)),
    lastError: row.lastError ?? null,
    lastWorkerHeartbeatAt: row.lastWorkerHeartbeatAt
      ? row.lastWorkerHeartbeatAt.toISOString()
      : null,
    createdAt: row.createdAt ? row.createdAt.toISOString() : null,
    updatedAt: row.updatedAt ? row.updatedAt.toISOString() : null,
  };
}

export async function createBgJob(input: {
  userId: number;
  name: string;
  mode: 'prerendered' | 'zone-colab';
  sectorId: string;
  daProfileId: string;
  model: string;
  overlapStepM: number;
  usePanoramaxMaterials: boolean;
  customPromptDirective?: string;
  overwriteExisting: boolean;
  planJson?: string;
  totalItems?: number;
}): Promise<BgJobSummary> {
  const id = `bg_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const initialStatus = input.mode === 'zone-colab' ? 'needs_render' : 'staging';
  const rows = await withDbRetry(
    () =>
      db
        .insert(bgJobs)
        .values({
          id,
          userId: input.userId,
          name: input.name.slice(0, 140),
          mode: input.mode,
          status: initialStatus,
          sectorId: input.sectorId,
          daProfileId: input.daProfileId,
          model: input.model,
          overlapStepM: input.overlapStepM,
          usePanoramaxMaterials: input.usePanoramaxMaterials,
          customPromptDirective: input.customPromptDirective?.slice(0, 2000) ?? null,
          overwriteExisting: input.overwriteExisting,
          planJson: input.planJson ?? null,
          totalItems: input.totalItems ?? 0,
          renderedItems: 0,
          completedItems: 0,
          failedItems: 0,
          publishedTiles: 0,
          totalCostUsd: 0,
          updatedAt: new Date(),
        })
        .returning(),
    'createBgJob',
  );
  return toSummary(rows[0]);
}

export async function getBgJobById(jobId: string): Promise<typeof bgJobs.$inferSelect | null> {
  const rows = await withDbRetry(
    () => db.select().from(bgJobs).where(eq(bgJobs.id, jobId)).limit(1),
    'getBgJobById',
  );
  return rows[0] ?? null;
}

export async function listBgJobsForUser(userId: number, limit = 20): Promise<BgJobSummary[]> {
  const rows = await withDbRetry(
    () =>
      db
        .select()
        .from(bgJobs)
        .where(eq(bgJobs.userId, userId))
        .orderBy(desc(bgJobs.createdAt))
        .limit(limit),
    'listBgJobsForUser',
  );
  return rows.map(toSummary);
}

export async function insertBgJobItems(
  jobId: string,
  items: Array<{
    orderIndex: number;
    blockKey: string;
    view: MapOrientation;
    mode: '2k' | '1k' | 'water-only';
    payload: BgJobItemPayload;
  }>,
): Promise<number> {
  if (items.length === 0) return 0;
  for (const item of items) {
    const id = `${jobId}_${item.orderIndex}_${item.view}`;
    await withDbRetry(
      () =>
        db
          .insert(bgJobItems)
          .values({
            id,
            jobId,
            orderIndex: item.orderIndex,
            blockKey: item.blockKey,
            view: item.view,
            mode: item.mode,
            status: 'pending',
            attempts: 0,
            payloadJson: JSON.stringify(item.payload),
            updatedAt: new Date(),
          })
          .onConflictDoNothing({ target: bgJobItems.id }),
      'insertBgJobItem',
    );
  }
  await refreshBgJobCounters(jobId);
  return items.length;
}

export async function refreshBgJobCounters(jobId: string): Promise<BgJobSummary | null> {
  const job = await getBgJobById(jobId);
  if (!job) return null;

  const statsRows = await withDbRetry(
    () =>
      db
        .select({
          status: bgJobItems.status,
          cnt: sql<number>`count(*)::int`,
          sumCost: sql<number>`coalesce(sum(${bgJobItems.costUsd}), 0)::double precision`,
          sumPub: sql<number>`coalesce(sum(${bgJobItems.publishedCount}), 0)::int`,
        })
        .from(bgJobItems)
        .where(eq(bgJobItems.jobId, jobId))
        .groupBy(bgJobItems.status),
    'refreshBgJobCounters',
  );

  let renderedItems = 0;
  let completedItems = 0;
  let failedItems = 0;
  let pendingItems = 0;
  let processingItems = 0;
  let publishedTiles = 0;
  let totalCostUsd = 0;

  for (const r of statsRows) {
    renderedItems += r.cnt;
    publishedTiles += r.sumPub;
    totalCostUsd += r.sumCost;
    if (r.status === 'done' || r.status === 'skipped') completedItems += r.cnt;
    else if (r.status === 'failed') failedItems += r.cnt;
    else if (r.status === 'pending') pendingItems += r.cnt;
    else if (r.status === 'processing') processingItems += r.cnt;
  }

  const totalItems = Math.max(job.totalItems, renderedItems);
  let nextStatus = job.status;
  if (
    (job.status === 'queued' || job.status === 'running') &&
    pendingItems === 0 &&
    processingItems === 0 &&
    renderedItems > 0 &&
    renderedItems >= totalItems
  ) {
    nextStatus = failedItems > 0 ? 'failed' : 'completed';
  }

  const updated = await withDbRetry(
    () =>
      db
        .update(bgJobs)
        .set({
          totalItems,
          renderedItems,
          completedItems,
          failedItems,
          publishedTiles,
          totalCostUsd: Number(totalCostUsd.toFixed(4)),
          status: nextStatus,
          updatedAt: new Date(),
        })
        .where(eq(bgJobs.id, jobId))
        .returning(),
    'updateBgJobCounters',
  );

  return updated[0] ? toSummary(updated[0]) : null;
}

export async function updateBgJobStatus(
  jobId: string,
  status: string,
  lastError?: string | null,
): Promise<BgJobSummary | null> {
  const patch: Partial<typeof bgJobs.$inferInsert> = {
    status,
    updatedAt: new Date(),
  };
  if (lastError !== undefined) patch.lastError = lastError;
  const rows = await withDbRetry(
    () => db.update(bgJobs).set(patch).where(eq(bgJobs.id, jobId)).returning(),
    'updateBgJobStatus',
  );
  return rows[0] ? toSummary(rows[0]) : null;
}

export async function requeueFailedItemsForJob(jobId: string): Promise<number> {
  const rows = await withDbRetry(
    () =>
      db
        .update(bgJobItems)
        .set({ status: 'pending', attempts: 0, errorMessage: null, updatedAt: new Date() })
        .where(and(eq(bgJobItems.jobId, jobId), eq(bgJobItems.status, 'failed')))
        .returning({ id: bgJobItems.id }),
    'requeueFailedItemsForJob',
  );
  await updateBgJobStatus(jobId, 'queued', null);
  await refreshBgJobCounters(jobId);
  return rows.length;
}

export async function deleteBgJob(jobId: string): Promise<void> {
  await withDbRetry(() => db.delete(bgJobs).where(eq(bgJobs.id, jobId)), 'deleteBgJob');
}

export async function recordWorkerHeartbeatForUser(userId: number): Promise<void> {
  await withDbRetry(
    () =>
      db
        .update(bgJobs)
        .set({ lastWorkerHeartbeatAt: new Date() })
        .where(
          and(
            eq(bgJobs.userId, userId),
            inArray(bgJobs.status, ['needs_render', 'queued', 'running']),
          ),
        ),
    'recordWorkerHeartbeatForUser',
  );
}

/**
 * Finds the oldest active job for `userId` that still needs Colab Playwright 3D rendering.
 */
export async function getNextJobNeedingRender(userId: number): Promise<{
  job: BgJobSummary;
  planJson: string;
  alreadyRenderedKeys: string[];
} | null> {
  const rows = await withDbRetry(
    () =>
      db
        .select()
        .from(bgJobs)
        .where(and(eq(bgJobs.userId, userId), eq(bgJobs.status, 'needs_render')))
        .orderBy(asc(bgJobs.createdAt))
        .limit(1),
    'getNextJobNeedingRender',
  );
  const job = rows[0];
  if (!job || !job.planJson) return null;

  const existingItems = await withDbRetry(
    () =>
      db
        .select({ blockKey: bgJobItems.blockKey, view: bgJobItems.view })
        .from(bgJobItems)
        .where(eq(bgJobItems.jobId, job.id)),
    'getExistingRenderedKeys',
  );

  return {
    job: toSummary(job),
    planJson: job.planJson,
    alreadyRenderedKeys: existingItems.map((i) => `${i.blockKey}__${i.view}`),
  };
}

/**
 * Atomically claims the next pending item across active (`queued` / `running`) jobs.
 * Also reclaims any orphaned `'processing'` item older than 4 minutes (e.g. after server restart).
 */
export async function claimNextPendingBgItem(filterUserId?: number): Promise<{
  job: typeof bgJobs.$inferSelect;
  item: typeof bgJobItems.$inferSelect;
} | null> {
  const staleThreshold = new Date(Date.now() - 4 * 60_000);
  await withDbRetry(
    () =>
      db
        .update(bgJobItems)
        .set({ status: 'pending', updatedAt: new Date() })
        .where(and(eq(bgJobItems.status, 'processing'), lt(bgJobItems.updatedAt, staleThreshold))),
    'reclaimStaleProcessingItems',
  );

  const jobConditions = [or(eq(bgJobs.status, 'running'), eq(bgJobs.status, 'queued'))];
  if (typeof filterUserId === 'number') {
    jobConditions.push(eq(bgJobs.userId, filterUserId));
  }

  const activeJobs = await withDbRetry(
    () =>
      db
        .select()
        .from(bgJobs)
        .where(and(...jobConditions))
        .orderBy(asc(bgJobs.createdAt))
        .limit(5),
    'findActiveBgJobs',
  );

  for (const job of activeJobs) {
    const candidates = await withDbRetry(
      () =>
        db
          .select()
          .from(bgJobItems)
          .where(and(eq(bgJobItems.jobId, job.id), eq(bgJobItems.status, 'pending')))
          .orderBy(asc(bgJobItems.attempts), asc(bgJobItems.orderIndex))
          .limit(1),
      'findNextPendingItem',
    );
    const cand = candidates[0];
    if (!cand) {
      await refreshBgJobCounters(job.id);
      continue;
    }

    const claimed = await withDbRetry(
      () =>
        db
          .update(bgJobItems)
          .set({
            status: 'processing',
            attempts: cand.attempts + 1,
            updatedAt: new Date(),
          })
          .where(and(eq(bgJobItems.id, cand.id), eq(bgJobItems.status, 'pending')))
          .returning(),
      'claimBgJobItem',
    );
    if (claimed[0]) {
      if (job.status === 'queued') {
        await updateBgJobStatus(job.id, 'running');
      }
      return { job: { ...job, status: 'running' }, item: claimed[0] };
    }
  }
  return null;
}

export async function finishBgJobItem(params: {
  itemId: string;
  jobId: string;
  status: 'done' | 'skipped' | 'pending' | 'failed';
  costUsd?: number;
  publishedCount?: number;
  errorMessage?: string | null;
  clearPayload?: boolean;
}): Promise<BgJobSummary | null> {
  const patch: Partial<typeof bgJobItems.$inferInsert> = {
    status: params.status,
    updatedAt: new Date(),
  };
  if (typeof params.costUsd === 'number') patch.costUsd = params.costUsd;
  if (typeof params.publishedCount === 'number') patch.publishedCount = params.publishedCount;
  if (params.errorMessage !== undefined) patch.errorMessage = params.errorMessage;
  if (params.clearPayload) patch.payloadJson = '{}';

  await withDbRetry(
    () => db.update(bgJobItems).set(patch).where(eq(bgJobItems.id, params.itemId)),
    'finishBgJobItem',
  );

  if (params.errorMessage) {
    await withDbRetry(
      () =>
        db
          .update(bgJobs)
          .set({ lastError: params.errorMessage?.slice(0, 260) ?? null, updatedAt: new Date() })
          .where(eq(bgJobs.id, params.jobId)),
      'recordBgJobLastError',
    );
  }

  return refreshBgJobCounters(params.jobId);
}
