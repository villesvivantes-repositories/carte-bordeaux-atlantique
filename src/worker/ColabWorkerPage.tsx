import { useEffect, useState } from 'react';
import { preRenderMegaBlockForQueue } from '../engine/megaBlockPreRenderer';
import { getDAProfileById } from '../shared/daProfiles';
import type { PlannedMegaBlock } from '../shared/lambert93';

declare global {
  interface Window {
    __COLAB_WORKER_TOKEN__?: string;
    __COLAB_WORKER_JOB_ID__?: string;
    __COLAB_WORKER_DONE__?: boolean;
    __COLAB_WORKER_ERROR__?: string;
  }
}

/**
 * Headless 3D WebGL Worker page (/worker) driven by Google Colab Pro Playwright (Piste 2).
 * Reads the scoped worker token strictly from in-memory window.__COLAB_WORKER_TOKEN__
 * (injected via Playwright add_init_script — never passed in URL query strings or localStorage).
 */
export function ColabWorkerPage() {
  const [statusText, setStatusText] = useState('Initialisation du worker 3D IGN…');
  const [progress, setProgress] = useState({ done: 0, total: 0 });

  useEffect(() => {
    let cancelled = false;

    const run = async () => {
      const token = (window.__COLAB_WORKER_TOKEN__ || '').trim();
      if (!token) {
        const msg = 'Jeton Worker absent (cette route est pilotée par le notebook Google Colab Pro).';
        setStatusText(msg);
        window.__COLAB_WORKER_ERROR__ = msg;
        return;
      }

      const headers = {
        'X-Worker-Token': token,
        'Content-Type': 'application/json',
      };

      try {
        const nextRes = await fetch('/api/bg-worker/next-render', { headers });
        if (!nextRes.ok) {
          throw new Error(`Accès worker refusé (${nextRes.status}).`);
        }
        const { next } = (await nextRes.json()) as {
          next: {
            job: { id: string; daProfileId: string; name: string };
            planJson: string;
            alreadyRenderedKeys: string[];
          } | null;
        };

        if (!next) {
          console.log('[Worker3D] Aucun lot en attente de rendu 3D.');
          setStatusText('Aucun lot en attente de rendu 3D.');
          window.__COLAB_WORKER_DONE__ = true;
          return;
        }

        const blocks = JSON.parse(next.planJson) as PlannedMegaBlock[];
        const daProfile = getDAProfileById(next.job.daProfileId);
        const alreadyKeys = new Set(next.alreadyRenderedKeys || []);
        const totalViewPlans = blocks.reduce((s, b) => s + b.viewPlans.length, 0);
        setProgress({ done: alreadyKeys.size, total: totalViewPlans });
        console.log(
          `[Worker3D] Lot ${next.job.id} (${next.job.name}) : ${blocks.length} blocs / ${totalViewPlans} appels (${alreadyKeys.size} déjà rendus).`,
        );

        let orderCursor = 0;
        let doneCount = alreadyKeys.size;

        for (let bi = 0; bi < blocks.length; bi++) {
          if (cancelled) return;
          const blk = blocks[bi];
          const blockStartIdx = orderCursor;
          orderCursor += blk.viewPlans.length;

          const hasUnrendered = blk.viewPlans.some(
            (vp) => !alreadyKeys.has(`${blk.blockKey}__${vp.view}`),
          );
          if (!hasUnrendered) continue;

          setStatusText(`Rendu 3D IGN bloc ${bi + 1}/${blocks.length} (${blk.blockKey})…`);
          const items = await preRenderMegaBlockForQueue({
            blk,
            startOrderIndex: blockStartIdx,
            daProfile,
            skipEmptyOpenWater: true,
            alreadyRenderedKeys: alreadyKeys,
            cancelCheck: () => cancelled,
          });

          if (items.length > 0) {
            const upRes = await fetch(`/api/bg-worker/jobs/${encodeURIComponent(next.job.id)}/items`, {
              method: 'POST',
              headers,
              body: JSON.stringify({ items }),
            });
            if (!upRes.ok) {
              const errBody = (await upRes.json().catch(() => ({}))) as { error?: string };
              throw new Error(errBody.error || `Échec dépôt bloc ${bi + 1} (${upRes.status})`);
            }
            doneCount += items.length;
            setProgress({ done: doneCount, total: totalViewPlans });
            console.log(
              `[Worker3D] Bloc ${bi + 1}/${blocks.length} déposé (+${items.length} · ${doneCount}/${totalViewPlans})`,
            );
          }
        }

        const finRes = await fetch(`/api/bg-worker/jobs/${encodeURIComponent(next.job.id)}/rendered`, {
          method: 'POST',
          headers,
          body: JSON.stringify({}),
        });
        if (!finRes.ok) {
          throw new Error(`Impossible de finaliser le rendu 3D (${finRes.status}).`);
        }

        console.log(`[Worker3D] Rendu 3D complet pour ${next.job.id} ! Passage au pipeline IA.`);
        setStatusText('Rendu 3D IGN terminé et déposé en base.');
        window.__COLAB_WORKER_DONE__ = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Erreur worker 3D.';
        console.error('[Worker3D] Erreur:', msg);
        setStatusText(msg);
        window.__COLAB_WORKER_ERROR__ = msg;
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="min-h-screen bg-[#0F1720] text-[#E6EEF6] flex items-center justify-center p-6 font-sans">
      <div className="max-w-md w-full bg-[#16202C] border border-[#283544] rounded-xl p-5 space-y-3">
        <div className="text-xs uppercase tracking-wider text-[#5CE0A4] font-semibold">
          Worker 3D Autonome · Colab Pro
        </div>
        <div className="text-sm font-medium">{statusText}</div>
        {progress.total > 0 && (
          <div className="space-y-1">
            <div className="h-2 bg-[#243242] rounded-full overflow-hidden">
              <div
                className="h-full bg-[#2E7D5B] transition-all"
                style={{ width: `${Math.min(100, Math.round((progress.done / progress.total) * 100))}%` }}
              />
            </div>
            <div className="text-[11px] text-[#8DA2B5]">
              {progress.done} / {progress.total} blocs 3D déposés
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
