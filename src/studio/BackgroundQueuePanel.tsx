import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Cloud,
  Copy,
  Download,
  KeyRound,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Server,
  Trash2,
} from 'lucide-react';
import {
  controlBgJobApi,
  createWorkerTokenApi,
  deleteBgJobApi,
  downloadColabNotebookApi,
  fetchBgJobs,
  fetchWorkerTokenStatus,
  revokeWorkerTokenApi,
  type BgJobSummaryClient,
} from '../lib/api';

interface BackgroundQueuePanelProps {
  onTilesPublishedRefresh: () => void;
  refreshTrigger: number;
}

function formatStatusBadge(status: string): { label: string; cls: string } {
  switch (status) {
    case 'needs_render':
      return {
        label: 'Attente 3D Colab',
        cls: 'bg-[#EDE9FE] text-[#5B21B6] dark:bg-[#2E1F4F] dark:text-[#C4B5FD]',
      };
    case 'staging':
      return {
        label: 'Dépôt 3D…',
        cls: 'bg-[#E0F2FE] text-[#075985] dark:bg-[#173247] dark:text-[#7DD3FC]',
      };
    case 'queued':
      return {
        label: 'En file',
        cls: 'bg-[#FEF3C7] text-[#92400E] dark:bg-[#3B2E14] dark:text-[#FCD34D]',
      };
    case 'running':
      return {
        label: 'En cours',
        cls: 'bg-[#D1FAE5] text-[#065F46] dark:bg-[#11362B] dark:text-[#6EE7B7]',
      };
    case 'paused':
      return {
        label: 'En pause',
        cls: 'bg-[#F1F5F9] text-[#475569] dark:bg-[#243140] dark:text-[#CBD5E1]',
      };
    case 'completed':
      return {
        label: 'Terminé',
        cls: 'bg-[#DCFCE7] text-[#166534] dark:bg-[#123823] dark:text-[#86EFAC]',
      };
    case 'failed':
      return {
        label: 'Échecs partiels',
        cls: 'bg-[#FEE2E2] text-[#991B1B] dark:bg-[#3F1A1A] dark:text-[#FCA5A5]',
      };
    default:
      return {
        label: status,
        cls: 'bg-[#F1F5F9] text-[#475569] dark:bg-[#243140] dark:text-[#CBD5E1]',
      };
  }
}

function formatHeartbeatAge(iso: string | null): string | null {
  if (!iso) return null;
  const ageSec = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (ageSec < 90) return `Colab actif (il y a ${ageSec} s)`;
  if (ageSec < 600) return `Colab vu il y a ${Math.round(ageSec / 60)} min`;
  return null;
}

export function BackgroundQueuePanel({
  onTilesPublishedRefresh,
  refreshTrigger,
}: BackgroundQueuePanelProps) {
  const [jobs, setJobs] = useState<BgJobSummaryClient[]>([]);
  const [serverRunning, setServerRunning] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showColabSetup, setShowColabSetup] = useState(false);
  const [tokenStatus, setTokenStatus] = useState<{
    active: boolean;
    prefix: string | null;
    createdAt: string | null;
  }>({ active: false, prefix: null, createdAt: null });
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busyColab, setBusyColab] = useState(false);
  const isPrivateDevPreview =
    typeof window !== 'undefined' && window.location.hostname.startsWith('ais-dev-');
  const [deployedOrigin, setDeployedOrigin] = useState<string>(() => {
    if (typeof window === 'undefined') return '';
    try {
      return window.localStorage.getItem('atelier_colab_deployed_origin') || '';
    } catch {
      return '';
    }
  });
  const lastPublishedTotalRef = useRef<number>(0);

  const loadJobs = useCallback(async () => {
    try {
      const data = await fetchBgJobs();
      setJobs(data.jobs);
      setServerRunning(data.serverLoopRunning);
      const sumPub = data.jobs.reduce((s, j) => s + (j.publishedTiles || 0), 0);
      if (lastPublishedTotalRef.current > 0 && sumPub > lastPublishedTotalRef.current) {
        onTilesPublishedRefresh();
      }
      lastPublishedTotalRef.current = sumPub;
      setError(null);
    } catch {
      // Silent background poll
    }
  }, [onTilesPublishedRefresh]);

  const loadTokenStatus = useCallback(async () => {
    try {
      const st = await fetchWorkerTokenStatus();
      setTokenStatus(st);
    } catch {
      // Ignore
    }
  }, []);

  useEffect(() => {
    void loadJobs();
    void loadTokenStatus();
  }, [loadJobs, loadTokenStatus, refreshTrigger]);

  const hasActiveJob = jobs.some((j) =>
    ['staging', 'needs_render', 'queued', 'running'].includes(j.status),
  );

  useEffect(() => {
    if (!hasActiveJob) return;
    const id = window.setInterval(() => {
      void loadJobs();
    }, 7000);
    return () => window.clearInterval(id);
  }, [hasActiveJob, loadJobs]);

  const handleAction = async (
    jobId: string,
    action: 'start' | 'resume' | 'pause' | 'cancel' | 'retry_failed',
  ) => {
    setLoading(true);
    setError(null);
    try {
      await controlBgJobApi(jobId, action);
      await loadJobs();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur sur le lot.');
    } finally {
      setLoading(false);
    }
  };

  const handleDelete = async (jobId: string) => {
    setLoading(true);
    setError(null);
    try {
      await deleteBgJobApi(jobId);
      await loadJobs();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur suppression.');
    } finally {
      setLoading(false);
    }
  };

  const handleCreateToken = async () => {
    setBusyColab(true);
    setError(null);
    try {
      const created = await createWorkerTokenApi();
      setRevealedToken(created.token);
      setTokenStatus({ active: true, prefix: created.prefix, createdAt: created.createdAt });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Impossible de créer le jeton.');
    } finally {
      setBusyColab(false);
    }
  };

  const handleRevokeToken = async () => {
    setBusyColab(true);
    setError(null);
    try {
      await revokeWorkerTokenApi();
      setRevealedToken(null);
      setTokenStatus({ active: false, prefix: null, createdAt: null });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Impossible de révoquer le jeton.');
    } finally {
      setBusyColab(false);
    }
  };

  const handleDownloadNotebook = async () => {
    setBusyColab(true);
    setError(null);
    try {
      await downloadColabNotebookApi(deployedOrigin.trim() || undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Échec téléchargement notebook.');
    } finally {
      setBusyColab(false);
    }
  };

  const handleDeployedOriginChange = (value: string) => {
    setDeployedOrigin(value);
    try {
      window.localStorage.setItem('atelier_colab_deployed_origin', value);
    } catch {
      // Ignore storage errors
    }
  };

  const handleCopyToken = async () => {
    if (!revealedToken) return;
    try {
      await navigator.clipboard.writeText(revealedToken);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback ignored
    }
  };

  return (
    <div className="bg-white dark:bg-[#161F29] border border-[#D8E0E8] dark:border-[#283544] rounded-xl p-3 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Server className="w-3.5 h-3.5 text-[#1D5B79] dark:text-[#60B4DC]" />
          <span className="text-xs font-semibold text-[#141C24] dark:text-[#ECF2F8]">
            File autonome (Serveur + Colab Pro)
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setShowColabSetup((v) => !v)}
            className="px-2 py-1 text-[10px] font-medium border border-[#D8E0E8] dark:border-[#283544] hover:bg-[#F0F4F8] dark:hover:bg-[#1E2A36] rounded-md cursor-pointer flex items-center gap-1"
          >
            <Cloud className="w-3 h-3 text-[#6D28D9] dark:text-[#C4B5FD]" />
            <span>Colab Pro</span>
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadJobs()}
            title="Actualiser la file"
            className="p-1 text-[#526273] hover:text-[#141C24] dark:hover:text-white cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {error && (
        <div className="text-[11px] text-[#B91C1C] dark:text-[#FCA5A5] bg-[#FEF2F2] dark:bg-[#3B1818] border border-[#FECACA] dark:border-[#5C2424] rounded-lg px-2.5 py-1.5">
          {error}
        </div>
      )}

      {showColabSetup && (
        <div className="bg-[#F8FAFC] dark:bg-[#111820] border border-[#D8E0E8] dark:border-[#283544] rounded-lg p-2.5 space-y-2 text-[11px]">
          <div className="font-semibold text-[#141C24] dark:text-[#ECF2F8] flex items-center gap-1.5">
            <KeyRound className="w-3.5 h-3.5 text-[#6D28D9] dark:text-[#C4B5FD]" />
            <span>Configuration Worker Google Colab Pro</span>
          </div>
          <p className="text-[#526273] dark:text-[#93A5B8] leading-snug">
            Colab Pro pilote vos lots jusqu’à 24 h ordinateur éteint : il génère les bases 3D IGN
            (Piste 2) et garde le serveur éveillé sur les lots pré-rendus (Piste 1).
          </p>
          {isPrivateDevPreview && (
            <div className="bg-[#FFFBEB] dark:bg-[#2F2411] border border-[#FDE68A] dark:border-[#6B4F1D] rounded-md p-2 space-y-1.5 text-[10px]">
              <div className="font-semibold text-[#92400E] dark:text-[#FCD34D]">
                Aperçu privé AI Studio détecté (ais-dev-…)
              </div>
              <p className="text-[#78350F] dark:text-[#FDE68A] leading-snug">
                Google Colab ne peut pas joindre cette adresse privée (bloquée par cookie Google).
                Déployez d’abord l’application via <strong>Deploy App</strong> (fusée en haut à
                droite d’AI Studio), puis collez l’URL publique Cloud Run ci-dessous :
              </p>
              <input
                type="url"
                value={deployedOrigin}
                onChange={(e) => handleDeployedOriginChange(e.target.value)}
                placeholder="https://votre-app-xxxxx.run.app"
                className="w-full px-2 py-1 text-[11px] font-mono bg-white dark:bg-[#161F29] border border-[#D8E0E8] dark:border-[#283544] rounded text-[#141C24] dark:text-[#ECF2F8]"
              />
            </div>
          )}
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              disabled={busyColab}
              onClick={handleCreateToken}
              className="px-2.5 py-1.5 text-[11px] font-medium bg-[#6D28D9] hover:bg-[#5B21B6] text-white rounded-md cursor-pointer disabled:opacity-50"
            >
              {tokenStatus.active ? 'Renouveler le jeton' : 'Générer un jeton Worker'}
            </button>
            <button
              type="button"
              disabled={busyColab}
              onClick={handleDownloadNotebook}
              className="px-2.5 py-1.5 text-[11px] font-medium bg-[#1D5B79] hover:bg-[#174A63] text-white rounded-md cursor-pointer flex items-center gap-1 disabled:opacity-50"
            >
              <Download className="w-3 h-3" />
              <span>Télécharger notebook (.ipynb)</span>
            </button>
            {tokenStatus.active && (
              <button
                type="button"
                disabled={busyColab}
                onClick={handleRevokeToken}
                className="px-2 py-1.5 text-[11px] text-[#B91C1C] dark:text-[#FCA5A5] hover:underline cursor-pointer"
              >
                Révoquer
              </button>
            )}
          </div>
          {tokenStatus.active && !revealedToken && (
            <div className="text-[10px] text-[#526273] dark:text-[#93A5B8]">
              Jeton actif : <code className="font-mono">{tokenStatus.prefix}…</code> (non réaffichable — renouvelez-le si besoin).
            </div>
          )}
          {revealedToken && (
            <div className="bg-white dark:bg-[#161F29] border border-[#C4B5FD] dark:border-[#4C1D95] rounded-md p-2 space-y-1">
              <div className="text-[10px] font-medium text-[#5B21B6] dark:text-[#C4B5FD]">
                Copiez ce jeton maintenant (affiché une seule fois) et collez-le dans les Secrets Colab sous le nom <code>WORKER_TOKEN</code> :
              </div>
              <div className="flex items-center gap-1.5">
                <code className="text-[10px] font-mono break-all flex-1 text-[#141C24] dark:text-[#ECF2F8]">
                  {revealedToken}
                </code>
                <button
                  type="button"
                  onClick={handleCopyToken}
                  className="px-2 py-1 text-[10px] font-medium border border-[#D8E0E8] dark:border-[#283544] rounded hover:bg-[#F0F4F8] dark:hover:bg-[#1E2A36] cursor-pointer flex items-center gap-1 shrink-0"
                >
                  <Copy className="w-3 h-3" />
                  <span>{copied ? 'Copié' : 'Copier'}</span>
                </button>
              </div>
            </div>
          )}
          <ol className="list-decimal list-inside text-[10px] text-[#526273] dark:text-[#93A5B8] space-y-0.5">
            <li>Déployez l’application sur Cloud Run (bouton <strong>Deploy App</strong> en haut à droite d’AI Studio).</li>
            <li>Ouvrez le fichier <code>.ipynb</code> dans Google Colab Pro (avec l’URL publique déployée dans <code>APP_URL</code>).</li>
            <li>Ajoutez le secret <code>WORKER_TOKEN</code> (icône clé à gauche), puis lancez « Tout exécuter ».</li>
          </ol>
        </div>
      )}

      {jobs.length === 0 ? (
        <div className="text-[11px] text-[#526273] dark:text-[#93A5B8] leading-snug">
          Aucun lot en file. Sélectionnez une zone sur la carte puis choisissez{' '}
          <strong>File serveur autonome</strong> (1–2 min de dépôt) ou{' '}
          <strong>Envoyer sur Colab Pro</strong> (0 min sur le PC).
        </div>
      ) : (
        <div className="space-y-2 max-h-64 overflow-y-auto pr-0.5">
          {jobs.slice(0, 8).map((job) => {
            const badge = formatStatusBadge(job.status);
            const denom = Math.max(1, job.totalItems || job.renderedItems);
            const pct =
              job.status === 'needs_render'
                ? Math.min(100, Math.round((job.renderedItems / denom) * 100))
                : Math.min(100, Math.round((job.completedItems / denom) * 100));
            const hb = formatHeartbeatAge(job.lastWorkerHeartbeatAt);
            return (
              <div
                key={job.id}
                className="bg-[#F8FAFC] dark:bg-[#111820] border border-[#E2E8F0] dark:border-[#243140] rounded-lg p-2 space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-[#141C24] dark:text-[#ECF2F8] truncate">
                    {job.name}
                  </span>
                  <span className={`px-1.5 py-0.5 text-[10px] font-medium rounded shrink-0 ${badge.cls}`}>
                    {badge.label}
                  </span>
                </div>
                <div className="h-1.5 bg-[#E2E8F0] dark:bg-[#243140] rounded-full overflow-hidden">
                  <div
                    className={`h-full transition-all ${
                      job.status === 'needs_render' ? 'bg-[#7C3AED]' : 'bg-[#2E7D5B]'
                    }`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] text-[#526273] dark:text-[#93A5B8]">
                  <span>
                    {job.status === 'needs_render'
                      ? `3D : ${job.renderedItems}/${job.totalItems}`
                      : `Blocs : ${job.completedItems}/${job.totalItems} · ${job.publishedTiles} dalles · $${job.totalCostUsd.toFixed(2)}`}
                    {job.failedItems > 0 ? ` · ${job.failedItems} échec(s)` : ''}
                  </span>
                  <div className="flex items-center gap-1">
                    {(job.status === 'running' || job.status === 'queued') && (
                      <button
                        type="button"
                        onClick={() => void handleAction(job.id, 'pause')}
                        title="Mettre en pause"
                        className="p-1 hover:text-[#141C24] dark:hover:text-white cursor-pointer"
                      >
                        <Pause className="w-3 h-3" />
                      </button>
                    )}
                    {(job.status === 'paused' || job.status === 'staging') && (
                      <button
                        type="button"
                        onClick={() => void handleAction(job.id, 'resume')}
                        title="Reprendre"
                        className="p-1 text-[#2E7D5B] hover:opacity-80 cursor-pointer"
                      >
                        <Play className="w-3 h-3" />
                      </button>
                    )}
                    {job.failedItems > 0 && (
                      <button
                        type="button"
                        onClick={() => void handleAction(job.id, 'retry_failed')}
                        title="Relancer les blocs en échec"
                        className="p-1 text-[#D97706] hover:opacity-80 cursor-pointer"
                      >
                        <RotateCcw className="w-3 h-3" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleDelete(job.id)}
                      title="Supprimer ce lot de la file"
                      className="p-1 hover:text-[#B91C1C] cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
                {hb && ['needs_render', 'queued', 'running'].includes(job.status) && (
                  <div className="text-[10px] text-[#6D28D9] dark:text-[#C4B5FD]">{hb}</div>
                )}
                {!hb && serverRunning && job.status === 'running' && (
                  <div className="text-[10px] text-[#2E7D5B] dark:text-[#5CE0A4]">
                    Moteur serveur autonome actif
                  </div>
                )}
                {job.lastError && job.status !== 'completed' && (
                  <div className="text-[10px] text-[#B91C1C] dark:text-[#FCA5A5] truncate">
                    {job.lastError}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
