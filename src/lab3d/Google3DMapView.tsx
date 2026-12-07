import React, { useCallback, useMemo, useRef, useState } from 'react';
import { APIProvider } from '@vis.gl/react-google-maps';
import {
  GestureHandling,
  Map3D,
  MapMode,
  type Map3DCameraChangedEvent,
  type Map3DRef,
} from '@vis.gl/react-google-maps/3d';
import { Aperture, Compass, Globe, Orbit, RotateCcw, Tag, X } from 'lucide-react';
import { lambert93ToWgs84, wgs84ToLambert93 } from '../shared/lambert93';
import type { MapOrientation } from '../shared/types';

interface Google3DMapViewProps {
  centerE: number;
  centerN: number;
  initialOrientation: MapOrientation;
  initialRangeM?: number;
  onSyncCenter?: (e: number, n: number) => void;
  onExit: (lastCenter?: { e: number; n: number }) => void;
}

const ORIENTATION_HEADINGS: Record<MapOrientation, number> = {
  SE: 315,
  NE: 225,
  SO: 45,
  NO: 135,
  PLAN: 0,
};

const QUICK_SPOTS: Array<{ id: string; label: string; lat: number; lng: number; range: number; heading: number; tilt: number }> = [
  { id: 'bourse', label: 'Place de la Bourse', lat: 44.8413, lng: -0.5698, range: 620, heading: 315, tilt: 58 },
  { id: 'pierre', label: 'Pont de Pierre', lat: 44.8384, lng: -0.5625, range: 780, heading: 300, tilt: 56 },
  { id: 'chaban', label: 'Pont Chaban-Delmas', lat: 44.8584, lng: -0.5515, range: 720, heading: 235, tilt: 60 },
  { id: 'aquitaine', label: 'Pont d’Aquitaine', lat: 44.8797, lng: -0.5364, range: 1100, heading: 220, tilt: 58 },
  { id: 'chartrons', label: 'Chartrons / Quais', lat: 44.8520, lng: -0.5670, range: 680, heading: 315, tilt: 58 },
  { id: 'arcachon', label: 'Dune du Pilat', lat: 44.5897, lng: -1.2133, range: 1850, heading: 120, tilt: 56 },
];

export const Google3DMapView: React.FC<Google3DMapViewProps> = ({
  centerE,
  centerN,
  initialOrientation,
  initialRangeM = 760,
  onSyncCenter,
  onExit,
}) => {
  const apiKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '';
  const map3dRef = useRef<Map3DRef | null>(null);

  const initialGeo = useMemo(() => lambert93ToWgs84(centerE, centerN), [centerE, centerN]);
  const initialHeading = ORIENTATION_HEADINGS[initialOrientation] ?? 315;
  const initialTilt = initialOrientation === 'PLAN' ? 0 : 58;

  const [activeOrient, setActiveOrient] = useState<MapOrientation>(initialOrientation);
  const [mapMode, setMapMode] = useState<MapMode>(MapMode.SATELLITE);
  const [maquetteFilter, setMaquetteFilter] = useState<boolean>(true);
  const [orbiting, setOrbiting] = useState<boolean>(false);
  const [mapError, setMapError] = useState<string | null>(null);

  const latestCenterRef = useRef<{ lat: number; lng: number; altitude: number; range: number; tilt: number; heading: number }>({
    lat: initialGeo.lat,
    lng: initialGeo.lon,
    altitude: 16,
    range: Math.max(240, Math.min(4500, initialRangeM)),
    tilt: initialTilt,
    heading: initialHeading,
  });

  const handleCameraChanged = useCallback(
    (ev: Map3DCameraChangedEvent) => {
      const c = ev.detail?.center;
      if (!c || !Number.isFinite(c.lat) || !Number.isFinite(c.lng)) return;
      latestCenterRef.current = {
        lat: c.lat,
        lng: c.lng,
        altitude: Number.isFinite(c.altitude) ? c.altitude : 16,
        range: Number.isFinite(ev.detail.range) ? ev.detail.range : latestCenterRef.current.range,
        tilt: Number.isFinite(ev.detail.tilt) ? ev.detail.tilt : latestCenterRef.current.tilt,
        heading: Number.isFinite(ev.detail.heading) ? ev.detail.heading : latestCenterRef.current.heading,
      };
    },
    [],
  );

  const flyToOrientation = useCallback((orient: MapOrientation) => {
    setActiveOrient(orient);
    setOrbiting(false);
    const cur = latestCenterRef.current;
    map3dRef.current?.stopCameraAnimation();
    map3dRef.current?.flyCameraTo({
      endCamera: {
        center: { lat: cur.lat, lng: cur.lng, altitude: cur.altitude },
        range: Math.max(250, Math.min(5000, cur.range)),
        tilt: orient === 'PLAN' ? 0 : 58,
        heading: ORIENTATION_HEADINGS[orient],
        roll: 0,
      },
      durationMillis: 750,
    });
  }, []);

  const flyToSpot = useCallback((spot: (typeof QUICK_SPOTS)[number]) => {
    setOrbiting(false);
    map3dRef.current?.stopCameraAnimation();
    map3dRef.current?.flyCameraTo({
      endCamera: {
        center: { lat: spot.lat, lng: spot.lng, altitude: 16 },
        range: spot.range,
        tilt: spot.tilt,
        heading: spot.heading,
        roll: 0,
      },
      durationMillis: 1100,
    });
  }, []);

  const toggleOrbit = useCallback(() => {
    if (orbiting) {
      map3dRef.current?.stopCameraAnimation();
      setOrbiting(false);
      return;
    }
    const cur = latestCenterRef.current;
    setOrbiting(true);
    map3dRef.current?.flyCameraAround({
      camera: {
        center: { lat: cur.lat, lng: cur.lng, altitude: cur.altitude },
        range: Math.max(300, Math.min(2400, cur.range)),
        tilt: Math.max(48, Math.min(68, cur.tilt || 58)),
        heading: cur.heading,
        roll: 0,
      },
      durationMillis: 24000,
      repeatCount: 1,
    });
  }, [orbiting]);

  const handleExit = useCallback(() => {
    map3dRef.current?.stopCameraAnimation();
    const cur = latestCenterRef.current;
    const l93 = wgs84ToLambert93(cur.lng, cur.lat);
    if (Number.isFinite(l93.E) && Number.isFinite(l93.N)) {
      onSyncCenter?.(l93.E, l93.N);
      onExit({ e: l93.E, n: l93.N });
      return;
    }
    onExit();
  }, [onExit, onSyncCenter]);

  if (!apiKey) {
    return (
      <div className="fixed inset-0 z-30 bg-[#111824] text-white flex flex-col items-center justify-center p-6 text-center gap-4">
        <Globe className="w-8 h-8 text-amber-400" />
        <div className="max-w-md space-y-1.5">
          <h2 className="text-base font-semibold">Clé Google Maps Platform non disponible</h2>
          <p className="text-xs text-slate-300">
            Configurez <code className="px-1 py-0.5 bg-white/10 rounded">VITE_GOOGLE_MAPS_API_KEY</code> pour
            afficher les tuiles 3D photoréalistes Google Maps.
          </p>
        </div>
        <button
          type="button"
          onClick={() => onExit()}
          className="px-4 py-2 rounded-xl bg-white text-slate-900 text-xs font-semibold hover:bg-slate-100 cursor-pointer"
        >
          Retour à la carte IGN
        </button>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-20 bg-[#101822] overflow-hidden">
      {/* Live Photorealistic 3D Map container with optional warm Tilt-Shift miniature filter */}
      <div
        className={`w-full h-full transition-[filter] duration-300 ${
          maquetteFilter
            ? 'saturate-[1.32] contrast-[1.07] brightness-[1.04] sepia-[0.06]'
            : ''
        }`}
      >
        <APIProvider
          apiKey={apiKey}
          version="beta"
          libraries={['maps3d']}
          language="fr"
          region="FR"
        >
          <Map3D
            ref={map3dRef}
            internalUsageAttributionIds={['gmp_mcp_codeassist_v1_aistudio']}
            mode={mapMode}
            gestureHandling={GestureHandling.GREEDY}
            defaultLabelsDisabled={mapMode === MapMode.SATELLITE}
            defaultCenter={{
              lat: initialGeo.lat,
              lng: initialGeo.lon,
              altitude: 16,
            }}
            defaultRange={Math.max(240, Math.min(4500, initialRangeM))}
            defaultHeading={initialHeading}
            defaultTilt={initialTilt}
            defaultRoll={0}
            onCameraChanged={handleCameraChanged}
            onAnimationEnd={() => setOrbiting(false)}
            onError={() =>
              setMapError(
                'Impossible de charger la vue 3D Google Maps (WebGL ou quota temporaire).',
              )
            }
            className="w-full h-full block"
            style={{ width: '100%', height: '100%' }}
          />
        </APIProvider>
      </div>

      {/* Non-interactive optical tilt-shift miniature depth-of-field bands when Maquette mode is active */}
      {maquetteFilter && (
        <>
          <div
            className="pointer-events-none absolute inset-x-0 top-0 h-[22vh] backdrop-blur-[2.5px]"
            style={{
              WebkitMaskImage: 'linear-gradient(to bottom, rgba(0,0,0,0.92) 0%, rgba(0,0,0,0) 100%)',
              maskImage: 'linear-gradient(to bottom, rgba(0,0,0,0.92) 0%, rgba(0,0,0,0) 100%)',
            }}
          />
          <div
            className="pointer-events-none absolute inset-x-0 bottom-0 h-[20vh] backdrop-blur-[2.5px]"
            style={{
              WebkitMaskImage: 'linear-gradient(to top, rgba(0,0,0,0.92) 0%, rgba(0,0,0,0) 100%)',
              maskImage: 'linear-gradient(to top, rgba(0,0,0,0.92) 0%, rgba(0,0,0,0) 100%)',
            }}
          />
        </>
      )}

      {/* Top Quick-Jump Bar */}
      <div className="absolute top-3 left-3 right-3 z-30 flex flex-wrap items-center justify-between gap-2 pointer-events-none">
        <div className="pointer-events-auto flex items-center gap-2 bg-white/92 dark:bg-[#141C24]/92 backdrop-blur-md border border-[#D8E0E8]/90 dark:border-[#283544] rounded-xl px-3 py-1.5 shadow-md">
          <Globe className="w-4 h-4 text-[#1D5B79]" />
          <span className="text-xs font-semibold text-[#141C24] dark:text-white">
            Google Maps 3D Photoréaliste
          </span>
          <span className="hidden sm:inline text-[11px] text-[#64748B] dark:text-[#94A3B8]">
            · Clic gauche : déplacer · Shift / Clic droit : orbiter &amp; incliner
          </span>
        </div>

        <div className="pointer-events-auto flex items-center gap-1 overflow-x-auto max-w-full bg-white/92 dark:bg-[#141C24]/92 backdrop-blur-md border border-[#D8E0E8]/90 dark:border-[#283544] rounded-xl p-1 shadow-md">
          {QUICK_SPOTS.map((spot) => (
            <button
              key={spot.id}
              type="button"
              onClick={() => flyToSpot(spot)}
              className="px-2.5 py-1 rounded-lg text-[11px] font-medium text-[#334155] dark:text-[#CBD5E1] hover:bg-[#EDF2F7] dark:hover:bg-[#1E2A36] whitespace-nowrap transition-colors cursor-pointer"
            >
              {spot.label}
            </button>
          ))}
        </div>
      </div>

      {mapError && (
        <div className="absolute top-16 left-1/2 -translate-x-1/2 z-30 bg-[#FEF2F2] border border-[#FECACA] text-[#991B1B] px-4 py-2 rounded-xl text-xs font-medium shadow-md flex items-center gap-2">
          <span>{mapError}</span>
          <button
            type="button"
            onClick={() => setMapError(null)}
            className="p-0.5 hover:bg-[#FEE2E2] rounded cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Bottom Floating Dock matching LidarPainterlyLab style */}
      <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-30 max-w-[96vw]">
        <div className="bg-white/95 dark:bg-[#141C24]/95 backdrop-blur-md border border-[#D8E0E8]/90 dark:border-[#283544] rounded-2xl px-2.5 py-1.5 shadow-xl flex items-center gap-2 overflow-x-auto">
          <div className="flex items-center gap-1 shrink-0">
            <Compass className="w-3.5 h-3.5 text-[#526273] hidden md:block" />
            <div className="flex items-center gap-0.5 bg-[#EDF2F7] dark:bg-[#1E2A36] p-0.5 rounded-lg">
              {(['SE', 'NE', 'SO', 'NO', 'PLAN'] as MapOrientation[]).map((o) => (
                <button
                  key={o}
                  type="button"
                  onClick={() => flyToOrientation(o)}
                  className={`px-2 py-1 text-xs font-semibold rounded-md whitespace-nowrap transition-colors cursor-pointer ${
                    activeOrient === o
                      ? 'bg-[#1D5B79] text-white shadow-xs'
                      : 'text-[#526273] dark:text-[#93A5B8] hover:text-[#141C24]'
                  }`}
                >
                  {o}
                </button>
              ))}
            </div>
          </div>

          <div className="h-5 w-px bg-[#D8E0E8] dark:bg-[#283544] shrink-0" />

          <button
            type="button"
            onClick={() => setMaquetteFilter((v) => !v)}
            className={`flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold rounded-lg whitespace-nowrap transition-colors cursor-pointer shrink-0 ${
              maquetteFilter
                ? 'bg-[#B45309] text-white shadow-xs'
                : 'bg-[#EDF2F7] dark:bg-[#1E2A36] text-[#526273] dark:text-[#93A5B8]'
            }`}
            title="Effet Maquette Tilt-Shift (flou optique haut/bas + saturation ensoleillée)"
          >
            <Aperture className="w-3.5 h-3.5" />
            <span>Effet Maquette</span>
          </button>

          <button
            type="button"
            onClick={() =>
              setMapMode((m) => (m === MapMode.SATELLITE ? MapMode.HYBRID : MapMode.SATELLITE))
            }
            className={`flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold rounded-lg whitespace-nowrap transition-colors cursor-pointer shrink-0 ${
              mapMode === MapMode.HYBRID
                ? 'bg-[#1D5B79] text-white shadow-xs'
                : 'bg-[#EDF2F7] dark:bg-[#1E2A36] text-[#526273] dark:text-[#93A5B8]'
            }`}
            title="Afficher ou masquer les noms de rues et repères Google Maps"
          >
            <Tag className="w-3.5 h-3.5" />
            <span>{mapMode === MapMode.HYBRID ? 'Libellés ON' : 'Sans libellés'}</span>
          </button>

          <button
            type="button"
            onClick={toggleOrbit}
            className={`flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold rounded-lg whitespace-nowrap transition-colors cursor-pointer shrink-0 ${
              orbiting
                ? 'bg-[#D97706] text-white shadow-xs'
                : 'bg-[#EDF2F7] dark:bg-[#1E2A36] text-[#526273] dark:text-[#93A5B8]'
            }`}
            title="Orbite cinématique 360° autour du point ciblé"
          >
            <Orbit className="w-3.5 h-3.5" />
            <span>{orbiting ? 'Stop orbite' : 'Orbite 360°'}</span>
          </button>

          <div className="h-5 w-px bg-[#D8E0E8] dark:bg-[#283544] shrink-0" />

          <button
            type="button"
            onClick={handleExit}
            className="flex items-center gap-1.5 px-3 py-1 text-xs font-semibold rounded-lg bg-[#141C24] dark:bg-white text-white dark:text-[#141C24] hover:opacity-90 whitespace-nowrap transition-opacity cursor-pointer shrink-0"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Retour carte IGN</span>
          </button>
        </div>
      </div>
    </div>
  );
};
