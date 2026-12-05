import React, { useMemo } from 'react';
import { projectLambertToScreenM } from './lambert93';
import type { CommuneBoundary, MapOrientation } from './types';

interface CommunalBoundariesOverlayProps {
  communes: CommuneBoundary[];
  view: MapOrientation;
  /** Lambert-93 origin (E, N) corresponding to sx=0, syDown=0 */
  originE: number;
  originN: number;
  /** Top-left projected meter coordinate corresponding to SVG x=0, y=0 */
  minXM: number;
  minYM: number;
  /** SVG pixels per projected meter */
  pxPerM: number;
  widthPx: number;
  heightPx: number;
  /** Optional inline positioning style (used when mounted inside w-0 h-0 PublicMapViewer container) */
  style?: React.CSSProperties;
  className?: string;
}

/**
 * Exact orthographic isometric/plan overlay of official IGN ADMIN EXPRESS communal boundaries
 * (transparent yellow line adapted mathematically to all 4 isometric orientations NE/SE/SO/NO + PLAN).
 */
export function CommunalBoundariesOverlay({
  communes,
  view,
  originE,
  originN,
  minXM,
  minYM,
  pxPerM,
  widthPx,
  heightPx,
  style,
  className = 'absolute inset-0 pointer-events-none z-25',
}: CommunalBoundariesOverlayProps) {
  const projected = useMemo(() => {
    if (!communes.length || widthPx <= 0 || heightPx <= 0) return { pathD: '', labels: [] };

    const segments: string[] = [];
    const labels: Array<{ codeInsee: string; nom: string; x: number; y: number }> = [];
    const margin = Math.max(widthPx, heightPx) * 0.15;

    for (const c of communes) {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      const communeParts: string[] = [];

      for (const ring of c.rings) {
        if (ring.length < 3) continue;
        let ringD = '';
        for (let i = 0; i < ring.length; i++) {
          const { sx, syDown } = projectLambertToScreenM(
            ring[i][0] - originE,
            ring[i][1] - originN,
            view,
          );
          const x = (sx - minXM) * pxPerM;
          const y = (syDown - minYM) * pxPerM;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
          ringD += `${i === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`;
        }
        ringD += 'Z';
        communeParts.push(ringD);
      }

      // Skip communes completely outside the mosaic bounding box
      if (
        maxX < -margin ||
        minX > widthPx + margin ||
        maxY < -margin ||
        minY > heightPx + margin
      ) {
        continue;
      }

      segments.push(communeParts.join(' '));

      // Place commune name gently inside the visible intersection of the commune bbox & canvas
      const visMinX = Math.max(24, minX);
      const visMaxX = Math.min(widthPx - 24, maxX);
      const visMinY = Math.max(24, minY);
      const visMaxY = Math.min(heightPx - 24, maxY);
      if (visMaxX - visMinX > 90 && visMaxY - visMinY > 70) {
        const anchor = projectLambertToScreenM(c.labelE - originE, c.labelN - originN, view);
        const ax = (anchor.sx - minXM) * pxPerM;
        const ay = (anchor.syDown - minYM) * pxPerM;
        const lx =
          ax > visMinX + 20 && ax < visMaxX - 20 && ay > visMinY + 20 && ay < visMaxY - 20
            ? ax
            : (visMinX + visMaxX) * 0.5;
        const ly =
          ax > visMinX + 20 && ax < visMaxX - 20 && ay > visMinY + 20 && ay < visMaxY - 20
            ? ay
            : (visMinY + visMaxY) * 0.5;
        labels.push({ codeInsee: c.codeInsee, nom: c.nom, x: lx, y: ly });
      }
    }

    return { pathD: segments.join(' '), labels };
  }, [communes, view, originE, originN, minXM, minYM, pxPerM, widthPx, heightPx]);

  if (!projected.pathD) return null;

  const fontSize = Math.max(12, Math.min(48, Math.round(Math.min(widthPx, heightPx) * 0.022)));

  return (
    <svg
      viewBox={`0 0 ${widthPx} ${heightPx}`}
      width={widthPx}
      height={heightPx}
      style={style}
      className={className}
      aria-label="Limites communales IGN"
    >
      {/* Subtle dark contrast halo so translucent yellow stays legible over sand & bright roofs */}
      <path
        d={projected.pathD}
        fill="none"
        stroke="rgba(15, 23, 32, 0.28)"
        strokeWidth={4.5}
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      {/* Crisp translucent yellow communal boundary line */}
      <path
        d={projected.pathD}
        fill="none"
        stroke="rgba(250, 204, 21, 0.78)"
        strokeWidth={2.5}
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      {projected.labels.map((lbl) => (
        <text
          key={lbl.codeInsee}
          x={lbl.x}
          y={lbl.y}
          textAnchor="middle"
          dominantBaseline="middle"
          fontSize={fontSize}
          fontWeight={700}
          letterSpacing="0.08em"
          fill="rgba(254, 240, 138, 0.88)"
          stroke="rgba(15, 23, 32, 0.58)"
          strokeWidth={Math.max(1.5, fontSize * 0.14)}
          paintOrder="stroke"
          style={{ textTransform: 'uppercase', fontFamily: 'Inter, system-ui, sans-serif' }}
        >
          {lbl.nom}
        </text>
      ))}
    </svg>
  );
}
