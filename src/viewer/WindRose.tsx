import { Compass, Layers } from 'lucide-react';
import { getCameraDirection } from '../shared/lambert93';
import type { MapOrientation } from '../shared/types';

interface WindRoseProps {
  view: MapOrientation;
  onChangeView: (view: MapOrientation) => void;
  viewTileCounts?: Partial<Record<MapOrientation, number>>;
}

const ISO_VIEWS: Array<{ id: Exclude<MapOrientation, 'PLAN'>; label: string; title: string }> = [
  { id: 'NO', label: 'NO', title: 'Vue isométrique depuis le Nord-Ouest' },
  { id: 'NE', label: 'NE', title: 'Vue isométrique depuis le Nord-Est' },
  { id: 'SO', label: 'SO', title: 'Vue isométrique depuis le Sud-Ouest' },
  { id: 'SE', label: 'SE', title: 'Vue isométrique depuis le Sud-Est' },
];

export function WindRose({ view, onChangeView, viewTileCounts }: WindRoseProps) {
  const northAngleDeg = getCameraDirection(view).northArrowDeg;
  const isPlan = view === 'PLAN';
  const planCount = viewTileCounts?.PLAN ?? 0;

  return (
    <div
      className="flex flex-col items-center gap-2 select-none"
      aria-label="Rose des vents et sélecteur d’orientation"
    >
      <div className="bg-white/95 dark:bg-[#161F29]/95 border border-[#D8E0E8] dark:border-[#283544] rounded-xl shadow-md p-2.5 flex flex-col items-center gap-2">
        <div className="relative w-24 h-24 flex items-center justify-center">
          <svg viewBox="0 0 100 100" className="w-full h-full overflow-visible" aria-hidden="true">
            <circle
              cx="50"
              cy="50"
              r="44"
              fill="none"
              stroke="currentColor"
              className="text-[#D8E0E8] dark:text-[#2E3C4B]"
              strokeWidth="1.2"
            />
            <circle
              cx="50"
              cy="50"
              r="34"
              fill="none"
              stroke="currentColor"
              className="text-[#E6ECF1] dark:text-[#23303E]"
              strokeWidth="0.8"
              strokeDasharray="2 3"
            />
            <g
              style={{
                transform: `rotate(${northAngleDeg}deg)`,
                transformOrigin: '50px 50px',
                transition: 'transform 220ms cubic-bezier(0.16, 1, 0.3, 1)',
              }}
            >
              <polygon points="50,46 76,50 50,54" className="fill-[#94A3B4] dark:fill-[#5E7287]" />
              <polygon points="50,46 24,50 50,54" className="fill-[#CBD5E1] dark:fill-[#3D4E61]" />
              <polygon points="44,50 56,50 50,82" className="fill-[#B8C4D0] dark:fill-[#495B6E]" />
              <polygon points="44,50 56,50 50,15" fill="#C4533B" />
              <circle
                cx="50"
                cy="50"
                r="3.5"
                className="fill-white dark:fill-[#161F29]"
                stroke="#141C24"
                strokeWidth="1.4"
              />
              <text
                x="50"
                y="10"
                textAnchor="middle"
                fontSize="9.5"
                fontWeight="700"
                fill="#C4533B"
                className="font-mono-tabular"
              >
                N
              </text>
            </g>
          </svg>
        </div>

        <div className="grid grid-cols-2 gap-1 w-full">
          {ISO_VIEWS.map((item) => {
            const active = view === item.id;
            const cnt = viewTileCounts?.[item.id] ?? 0;
            return (
              <button
                key={item.id}
                type="button"
                title={
                  cnt > 0
                    ? `${item.title} (${cnt} dalles publiées)`
                    : `${item.title} (aperçu 3D temps réel — aucune dalle Gemini publiée)`
                }
                onClick={() => onChangeView(item.id)}
                className={`px-2 py-1 text-xs font-medium font-mono-tabular rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer flex items-center justify-center gap-1 focus-visible:outline-2 focus-visible:outline-[#1D5B79] ${
                  active
                    ? 'bg-[#1D5B79] text-white'
                    : cnt > 0
                      ? 'bg-[#E6F2F7] dark:bg-[#193040] text-[#143D52] dark:text-[#8AD4F5] hover:bg-[#D5E9F2]'
                      : 'bg-[#F0F4F8] dark:bg-[#1E2A36] text-[#6B7C8D] dark:text-[#7E92A6] hover:bg-[#E2EAF0] dark:hover:bg-[#273645]'
                }`}
              >
                <span>{item.label}</span>
                {viewTileCounts && (
                  <span className="text-[9px] opacity-80">{cnt > 0 ? cnt : '3D'}</span>
                )}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={() => onChangeView('PLAN')}
          title={
            planCount > 0
              ? `Vue en plan zénithale (${planCount} dalles publiées)`
              : 'Vue en plan zénithale (aperçu 3D temps réel — aucune dalle Gemini publiée)'
          }
          className={`w-full flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-[#1D5B79] ${
            isPlan
              ? 'bg-[#1D5B79] text-white'
              : 'bg-[#F0F4F8] dark:bg-[#1E2A36] text-[#334150] dark:text-[#C4D1DE] hover:bg-[#E2EAF0] dark:hover:bg-[#273645]'
          }`}
        >
          {isPlan ? <Compass className="w-3.5 h-3.5" /> : <Layers className="w-3.5 h-3.5" />}
          <span>Vue en plan{planCount > 0 ? ` (${planCount})` : ''}</span>
        </button>
      </div>
    </div>
  );
}
