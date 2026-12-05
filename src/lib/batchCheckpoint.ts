import type { MapOrientation } from '../shared/types';
import type { SelectedTileItem } from '../studio/LambertGridSelector';

const CHECKPOINT_STORAGE_KEY = 'carto_iso_active_batch_v1';
const MAX_CHECKPOINT_AGE_MS = 24 * 60 * 60 * 1000;

export interface ActiveBatchCheckpoint {
  version: 1;
  selectedZoneTiles: SelectedTileItem[];
  zoneDims: { cols: number; rows: number };
  view: MapOrientation;
  zoneGenerateAll4Iso: boolean;
  zoneUseMegaTile2x2: boolean;
  overlapEnabled: boolean;
  batchOverwriteExisting: boolean;
  startedAt: number;
  updatedAt: number;
}

export function saveBatchCheckpoint(
  input: Omit<ActiveBatchCheckpoint, 'version' | 'startedAt' | 'updatedAt'>,
): void {
  if (typeof window === 'undefined') return;
  try {
    const now = Date.now();
    const payload: ActiveBatchCheckpoint = {
      version: 1,
      ...input,
      startedAt: now,
      updatedAt: now,
    };
    window.localStorage.setItem(CHECKPOINT_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota errors
  }
}

export function touchBatchCheckpoint(): void {
  if (typeof window === 'undefined') return;
  try {
    const raw = window.localStorage.getItem(CHECKPOINT_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as ActiveBatchCheckpoint;
    if (parsed?.version !== 1) return;
    parsed.updatedAt = Date.now();
    window.localStorage.setItem(CHECKPOINT_STORAGE_KEY, JSON.stringify(parsed));
  } catch {
    // Ignore storage errors
  }
}

export function loadBatchCheckpoint(): ActiveBatchCheckpoint | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(CHECKPOINT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ActiveBatchCheckpoint;
    if (
      !parsed ||
      parsed.version !== 1 ||
      !Array.isArray(parsed.selectedZoneTiles) ||
      parsed.selectedZoneTiles.length === 0
    ) {
      window.localStorage.removeItem(CHECKPOINT_STORAGE_KEY);
      return null;
    }
    if (Date.now() - (parsed.updatedAt || parsed.startedAt || 0) > MAX_CHECKPOINT_AGE_MS) {
      window.localStorage.removeItem(CHECKPOINT_STORAGE_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function clearBatchCheckpoint(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(CHECKPOINT_STORAGE_KEY);
  } catch {
    // Ignore
  }
}
