import type { DAProfile } from './types.js';

export const DA_PROFILES: DAProfile[] = [
  {
    id: 'ligne-claire-bordeaux',
    name: 'Ligne Claire · Référence Bordeaux',
    subtitle:
      'Trait d’encre fin, toitures terre cuite, pierre claire, ombres portées franches et micro-pixel net (calibré sur bordeaux_test)',
    pixelSize: 1,
    outlineStrength: 0.72,
    saturation: 1.04,
    warmth: 0.04,
    sunContrast: 1.05,
    paletteSteps: 28,
    stylePromptDirective:
      'Franco-Belgian Ligne Claire micro-pixel architectural illustration matching the Bordeaux reference: razor-sharp fine dark charcoal ink outlines, rich warm terracotta clay tiled roofs, sunlit pale cream limestone walls, crisp diagonal cast shadows, multi-tone lush individual tree crowns (umbrella maritime pines vs rounded deciduous oaks), clean asphalt streets with tiny realistic cars and crosswalks.',
  },
  {
    id: 'gravure-littorale',
    name: 'Gravure Littorale & Encre',
    subtitle:
      'Contraste plus architectural, encrage soutenu et palette sable/pinède légèrement désaturée façon atlas',
    pixelSize: 1,
    outlineStrength: 0.85,
    saturation: 0.88,
    warmth: 0.02,
    sunContrast: 1.14,
    paletteSteps: 22,
    stylePromptDirective:
      'Architectural inked cartographic engraving with crisp dark sepia-charcoal linework, muted coastal sand and terracotta tones, deep forest pine greens, high clarity on building edges and road geometry.',
  },
  {
    id: 'pixel-art-fin',
    name: 'Pixel Art Isométrique Fin (2 px)',
    subtitle:
      'Grain pixel art assumé façon carte illustrée d’Annecy tout en gardant la précision métrique 0,25 m/px',
    pixelSize: 2,
    outlineStrength: 0.78,
    saturation: 1.1,
    warmth: 0.05,
    sunContrast: 1.08,
    paletteSteps: 18,
    stylePromptDirective:
      'Ultra-detailed fine isometric pixel art cartography (SimCity / Annecy illustrated map spirit), crisp 1-2px dark outlines, readable individual tiled roofs, stepped pixel shading on tree canopies and facades, warm sunny daylight.',
  },
  {
    id: 'aquarelle-atlas',
    name: 'Atlas Estival Pastel',
    subtitle:
      'Lumière douce de fin d’après-midi, ombres bleutées et trait d’encre plus discret',
    pixelSize: 1,
    outlineStrength: 0.55,
    saturation: 0.96,
    warmth: 0.1,
    sunContrast: 0.98,
    paletteSteps: 32,
    stylePromptDirective:
      'Warm sunlit European illustrated atlas style with soft golden limestone light, delicate fine ink outlines, cool blue-slate cast shadows, harmonious warm terracotta and coastal pine tones.',
  },
];

export function getDAProfileById(id: string): DAProfile {
  return DA_PROFILES.find((p) => p.id === id) ?? DA_PROFILES[0];
}
