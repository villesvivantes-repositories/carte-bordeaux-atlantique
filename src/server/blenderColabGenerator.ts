/**
 * Generates a self-contained Google Colab Pro (.ipynb) notebook for high-precision 0.25 m/px
 * cartographic multi-pass rendering (e.g., 512 m × 512 m witness at 2048 × 2048 px):
 *
 * 1. Official IGN Open Data collection (0 EUR):
 *    - LiDAR HD MNT + MNS at full 0.5 m/px resolution over a 768 m capture buffer (zero corner gaps!)
 *    - IGN BD ORTHO 20 cm/px transformed into clean, shadow-free painterly gouache ground (real gardens, hedges, yards)
 *    - IGN Cadastre Parcellaire Express (delicate parcel hairlines), BD TOPO v3 (buildings, roads/curbs, hydro), BD Forêt v2
 * 2. Architectural LoD2 roof reconstruction (Multi-Plane RANSAC + OBB gable fallback):
 *    - Real 0.35 m roof overhangs, fascia trim, chimneys, procedural roof tile courses & limestone window bays
 *    - Per-building Gironde terracotta / limestone / slate natural color variation
 * 3. Botanical Painterly Trees (ZERO bubble spheres!):
 *    - Local-maxima LiDAR HD canopy peak detection (exact real trunk positions)
 *    - Visible bark trunks + sculpted multi-tuft Pin maritime parasol & Chêne foliage clusters
 *    - Blended outward crown-sphere normals (Studio Ghibli / Matt DesLauriers broad sunlit gouache shading!)
 * 4. Headless Blender 4.2 LTS Cycles GPU (64 samples + OptiX/OIDN denoiser) rendering 3 RAW-aligned passes
 *    per orientation (SE, NE, SO, NO):
 *    - {orient}_albedo.png    : Clean Cycles DiffCol (albedo without baked dark shadows)
 *    - {orient}_normal.png    : RAW Linear World Normals swizzled to WebGL (X, Z, -Y)
 *    - {orient}_height_ao.png : RAW Linear R = normalized height, G = Cycles AO, B = TRUE Cycles ray-traced sun shadow!
 */

export interface BlenderNotebookParams {
  sectorName: string;
  centerE: number;
  centerN: number;
  spanM: number;
  renderPx?: number;
}

function makeMarkdownCell(lines: string[]) {
  return {
    cell_type: 'markdown',
    metadata: {},
    source: lines.map((l, i) => (i < lines.length - 1 ? `${l}\n` : l)),
  };
}

function makeCodeCell(code: string) {
  const lines = code.replace(/\r\n/g, '\n').split('\n');
  return {
    cell_type: 'code',
    execution_count: null,
    metadata: {},
    outputs: [],
    source: lines.map((l, i) => (i < lines.length - 1 ? `${l}\n` : l)),
  };
}

export function buildBlenderMultipassNotebook(params: BlenderNotebookParams): string {
  const sectorName = params.sectorName || 'Témoin fin · Lège Bourg (512 m · 0,25 m/px)';
  const centerE = Math.round(params.centerE || 372224);
  const centerN = Math.round(params.centerN || 6418816);
  const spanM = Math.max(256, Math.min(2048, Math.round(params.spanM || 512)));
  const renderPx = Math.max(1024, Math.min(4096, Math.round(params.renderPx || 2048)));

  const sectorSlug =
    sectorName
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 36) || `temoin-${spanM}m`;

  const cell1Config = `# === 1. CONFIGURATION DU TÉMOIN ULTRA-FIN 0,125 m/px (DA MASTER BORDEAUX) ===
SECTOR_ID   = ${JSON.stringify(sectorSlug)}
SECTOR_NAME = ${JSON.stringify(sectorName)}

# Centre Lambert-93 (EPSG:2154) : Lège Bourg (Mairie, tissu bâti, jardins, pinède & craste)
CENTER_E  = ${centerE}
CENTER_N  = ${centerN}
SPAN_M    = ${spanM}            # Cadre visible exact : 256 m en 2048 px OU 512 m en 4096 px = 0,125 m/px (80 px/maison !)
CAPTURE_M = int(SPAN_M * 1.55)  # Marge 1,55x pour couvrir les 4 coins isométriques sans bord vide

# Résolution finale (2048 px pour 256 m express ~90s, 4096 px pour dalle 512 m complète à 0,125 m/px)
RENDER_PX    = ${renderPx}
ORIENTATIONS = ["SE", "NE", "SO", "NO"]
RELIEF_SCALE = 1.35
CYCLES_SAMPLES = 48             # 48 samples + Denoiser Cycles GPU = ombres & AO ultra propres

# Optionnel : dossier contenant des dalles Bordeaux Métropole Agglo 3D (.obj)
BORDEAUX_3D_DIR = ""

# Sauvegarde automatique sur Google Drive
SAVE_TO_DRIVE = True
DRIVE_OUT_DIR = "/content/drive/MyDrive/Carto3D_MultiPass"

print(f"Témoin DA Master : {SECTOR_NAME} | L93=({CENTER_E}, {CENTER_N}) | Cadre {SPAN_M} m en {RENDER_PX} px ({SPAN_M/RENDER_PX:.3f} m/px) | Capture {CAPTURE_M} m")`;

  const cell2Install = `# === 2. INSTALLATION BLENDER 4.2 LTS HEADLESS + LIBS SIG PYTHON (0 €) ===
import os, subprocess, sys

if SAVE_TO_DRIVE:
    try:
        from google.colab import drive
        drive.mount('/content/drive')
        os.makedirs(DRIVE_OUT_DIR, exist_ok=True)
    except Exception as e:
        print("Drive non monté (mode local Colab) :", e)

os.makedirs("/content/work", exist_ok=True)

# Dépendances SIG / traitement d'image painterly / reconstruction LoD2
!pip -q install shapely scipy Pillow requests numpy opencv-python-headless

# Téléchargement & extraction de Blender 4.2 LTS Linux (headless, compatible CUDA/OptiX)
BLENDER_VER = "4.2.3"
BLENDER_DIR = f"/content/blender-{BLENDER_VER}-linux-x64"
BLENDER_BIN = f"{BLENDER_DIR}/blender"

if not os.path.exists(BLENDER_BIN):
    url = f"https://download.blender.org/release/Blender4.2/blender-{BLENDER_VER}-linux-x64.tar.xz"
    print("Téléchargement Blender 4.2 LTS...")
    !wget -q --show-progress "$url" -O /content/blender.tar.xz
    !tar -xf /content/blender.tar.xz -C /content/
    !rm -f /content/blender.tar.xz

!$BLENDER_BIN --version
!nvidia-smi --query-gpu=name,memory.total --format=csv,noheader || echo "Pas de GPU détecté (rendu CPU)"`;

  const cell3FetchData = `# === 3. COLLECTE OPEN DATA IGN HAUTE PRÉCISION (LIDAR HD 0,5 m + BD ORTHO 20 cm + CADASTRE + BD TOPO + BD FORÊT) ===
import io, json, math, time
import cv2
import numpy as np
import requests
from PIL import Image, ImageDraw
from scipy.ndimage import maximum_filter, gaussian_filter

WORK = "/content/work"
HALF_CAP = CAPTURE_M / 2.0
MIN_E, MAX_E = CENTER_E - HALF_CAP, CENTER_E + HALF_CAP
MIN_N, MAX_N = CENTER_N - HALF_CAP, CENTER_N + HALF_CAP
FULL_BBOX = f"{MIN_E},{MIN_N},{MAX_E},{MAX_N}"

def fetch_bytes(url, timeout=40, retries=2):
    for attempt in range(retries + 1):
        try:
            r = requests.get(url, timeout=timeout)
            if r.status_code == 200 and len(r.content) > 64:
                return r.content
        except Exception as e:
            if attempt == retries:
                print(f"  [WARN] Echec {url[:90]}... : {e}")
        time.sleep(0.8)
    return None

# 3.1 LiDAR HD MNT & MNS à résolution native ~0,5 m/px (1536x1536 en 2x2 tuiles 768px)
def fetch_ign_dem_grid(layer_primary, layer_fallback, grid_px=1536):
    tile_px = grid_px // 2
    full = np.full((grid_px, grid_px), np.nan, dtype=np.float32)
    mid_e = (MIN_E + MAX_E) / 2.0
    mid_n = (MIN_N + MAX_N) / 2.0
    quads = [
        (0, 0, MIN_E, mid_n, mid_e, MAX_N),
        (0, 1, mid_e, mid_n, MAX_E, MAX_N),
        (1, 0, MIN_E, MIN_N, mid_e, mid_n),
        (1, 1, mid_e, MIN_N, MAX_E, mid_n),
    ]
    for row, col, e0, n0, e1, n1 in quads:
        bb = f"{e0},{n0},{e1},{n1}"
        u1 = (f"https://data.geopf.fr/wms-r/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap"
              f"&LAYERS={layer_primary}&STYLES=&CRS=EPSG:2154&BBOX={bb}"
              f"&WIDTH={tile_px}&HEIGHT={tile_px}&FORMAT=image/x-bil;bits=32")
        raw = fetch_bytes(u1, timeout=40)
        arr = None
        if raw and len(raw) >= tile_px * tile_px * 4:
            a = np.frombuffer(raw[:tile_px * tile_px * 4], dtype='<f4').reshape((tile_px, tile_px)).copy()
            a[(a < -20) | (a > 4500) | ~np.isfinite(a)] = np.nan
            if np.isfinite(a).mean() > 0.15:
                arr = a
        if arr is None:
            u2 = u1.replace(layer_primary, layer_fallback)
            raw2 = fetch_bytes(u2, timeout=40)
            if raw2 and len(raw2) >= tile_px * tile_px * 4:
                a = np.frombuffer(raw2[:tile_px * tile_px * 4], dtype='<f4').reshape((tile_px, tile_px)).copy()
                a[(a < -20) | (a > 4500) | ~np.isfinite(a)] = np.nan
                arr = a
        if arr is not None:
            full[row*tile_px:(row+1)*tile_px, col*tile_px:(col+1)*tile_px] = arr
    valid = full[np.isfinite(full)]
    fill_val = float(np.percentile(valid, 1)) if len(valid) > 0 else 0.0
    return np.where(np.isfinite(full), full, max(0.0, fill_val))

print("1/3 Téléchargement IGN LiDAR HD MNT + MNS (résolution ~0,5 m/px)...")
mnt_grid = fetch_ign_dem_grid(
    "IGNF_LIDAR-HD_MNT_ELEVATION.ELEVATIONGRIDCOVERAGE.LAMB93",
    "ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES",
    grid_px=1536,
)
mns_grid = fetch_ign_dem_grid(
    "IGNF_LIDAR-HD_MNS_ELEVATION.ELEVATIONGRIDCOVERAGE.LAMB93",
    "ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES.MNS",
    grid_px=1536,
)
mns_grid = np.maximum(mns_grid, mnt_grid)
np.save(f"{WORK}/mnt.npy", mnt_grid)
np.save(f"{WORK}/mns.npy", mns_grid)
print(f"    MNT: {mnt_grid.min():.1f}m .. {mnt_grid.max():.1f}m | Canopée/Bâti max: {(mns_grid - mnt_grid).max():.1f}m")

# 3.2 Orthophoto IGN BD ORTHO 20 cm/px (assemblage 2x2 -> 2048x2048) pour un sol vivant (jardins, haies, allées, sable!)
print("2/3 Téléchargement BD ORTHO 20 cm + stylisation gouache du sol...")
def fetch_ign_ortho(grid_px=2048):
    tile_px = grid_px // 2
    canvas = Image.new("RGB", (grid_px, grid_px), (176, 188, 134))
    mid_e, mid_n = (MIN_E + MAX_E) / 2.0, (MIN_N + MAX_N) / 2.0
    quads = [
        (0, 0, MIN_E, mid_n, mid_e, MAX_N),
        (0, 1, mid_e, mid_n, MAX_E, MAX_N),
        (1, 0, MIN_E, MIN_N, mid_e, mid_n),
        (1, 1, mid_e, MIN_N, MAX_E, mid_n),
    ]
    for row, col, e0, n0, e1, n1 in quads:
        bb = f"{e0},{n0},{e1},{n1}"
        u = (f"https://data.geopf.fr/wms-r/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap"
             f"&LAYERS=ORTHOIMAGERY.ORTHOPHOTOS&STYLES=&CRS=EPSG:2154&BBOX={bb}"
             f"&WIDTH={tile_px}&HEIGHT={tile_px}&FORMAT=image/jpeg")
        raw = fetch_bytes(u, timeout=35)
        if raw:
            try:
                im = Image.open(io.BytesIO(raw)).convert("RGB")
                canvas.paste(im, (col * tile_px, row * tile_px))
            except Exception:
                pass
    return canvas

ortho_img = fetch_ign_ortho(grid_px=3072)
ortho_np = np.array(ortho_img, dtype=np.uint8)

# Nettoyage "Ligne Claire / Gouache éditoriale" de l'orthophoto (supprime le bruit satellite & les ombres sombres cuites!)
bgr = cv2.cvtColor(ortho_np, cv2.COLOR_RGB2BGR)
lab = cv2.cvtColor(bgr, cv2.COLOR_BGR2LAB).astype(np.float32)
L = lab[:, :, 0]
shadow_lift = np.clip((118.0 - L) / 118.0, 0.0, 1.0) ** 1.35 * 62.0
lab[:, :, 0] = np.clip(L + shadow_lift, 42.0, 238.0)
lab[:, :, 1] = np.clip((lab[:, :, 1] - 128.0) * 0.88 + 128.0, 0.0, 255.0)
lab[:, :, 2] = np.clip((lab[:, :, 2] - 128.0) * 1.08 + 131.0, 0.0, 255.0)
lifted = cv2.cvtColor(lab.astype(np.uint8), cv2.COLOR_LAB2BGR)
paint = cv2.bilateralFilter(lifted, 7, 36, 36)
paint = cv2.bilateralFilter(paint, 7, 26, 26)
ground_img = Image.fromarray(cv2.cvtColor(paint, cv2.COLOR_BGR2RGB))

# 3.3 Couches vectorielles IGN (BD TOPO + Cadastre + BD Forêt)
print("3/3 Téléchargement vecteurs IGN (Bâti, Cadastre, Routes, Hydro, BD Forêt)...")
def fetch_wfs(typename, bbox_str, count=3000):
    u = (f"https://data.geopf.fr/wfs/ows?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature"
         f"&OUTPUTFORMAT=application/json&SRSNAME=EPSG:2154"
         f"&TYPENAMES={typename}&BBOX={bbox_str},EPSG:2154&COUNT={count}")
    raw = fetch_bytes(u, timeout=35)
    if not raw:
        return []
    try:
        return json.loads(raw.decode('utf-8')).get('features', [])
    except Exception:
        return []

buildings_raw = fetch_wfs("BDTOPO_V3:batiment", FULL_BBOX, count=2500)
parcelles     = fetch_wfs("CADASTRALPARCELS.PARCELLAIRE_EXPRESS:parcelle", FULL_BBOX, count=2500)
hydro_surf    = fetch_wfs("BDTOPO_V3:surface_hydrographique", FULL_BBOX, count=400)
hydro_line    = fetch_wfs("BDTOPO_V3:troncon_hydrographique", FULL_BBOX, count=800)
routes        = fetch_wfs("BDTOPO_V3:troncon_de_route", FULL_BBOX, count=2500)
foret         = fetch_wfs("LANDCOVER.FORESTINVENTORY.V2:formation_vegetale", FULL_BBOX, count=400)

print(f"    Bâtiments: {len(buildings_raw)} | Parcelles: {len(parcelles)} | Routes: {len(routes)} | Hydro: {len(hydro_surf)}+{len(hydro_line)} | Forêt: {len(foret)}")

# 3.4 Composition du sol ultra-haute définition (3072x3072 -> ~0,13 m/px sur 256 m!) + marquages routiers & voitures
TEX_PX = 3072
PX_PER_M = TEX_PX / CAPTURE_M
overlay = Image.new("RGBA", (TEX_PX, TEX_PX), (0, 0, 0, 0))
mask_img = Image.new("RGB", (TEX_PX, TEX_PX), (0, 0, 0))  # R=eau, G=route/bâti exclusion, B=espèce forêt
dov = ImageDraw.Draw(overlay)
dm  = ImageDraw.Draw(mask_img)

def to_px(coords):
    return [((c[0] - MIN_E) / CAPTURE_M * TEX_PX, (MAX_N - c[1]) / CAPTURE_M * TEX_PX) for c in coords]

def iter_polys(geom):
    t, c = geom.get("type"), geom.get("coordinates", [])
    if t == "Polygon" and c:
        yield c[0]
    elif t == "MultiPolygon":
        for p in c:
            if p:
                yield p[0]

def iter_lines(geom):
    t, c = geom.get("type"), geom.get("coordinates", [])
    if t == "LineString":
        yield c
    elif t == "MultiLineString":
        for l in c:
            yield l

# 1) BD Forêt v2 : masque espèces (Pins maritimes vs Feuillus) + léger glacis sous-bois propre
for f in foret:
    p = f.get("properties", {})
    desc = f"{p.get('tfv','')} {p.get('essence','')} {p.get('tfv_g11','')}".lower()
    if any(k in desc for k in ["pin", "conif", "résin", "resin"]):
        sp_code, tint = 85, (148, 162, 108, 95)
    elif any(k in desc for k in ["feuillu", "chêne", "chene", "peuplier", "robinier"]):
        sp_code, tint = 170, (146, 170, 106, 85)
    else:
        sp_code, tint = 250, (148, 166, 108, 85)
    for ring in iter_polys(f.get("geometry", {})):
        pts = to_px(ring)
        if len(pts) >= 3:
            dov.polygon(pts, fill=tint)
            dm.polygon(pts, fill=(0, 0, sp_code))

# 2) Limites cadastrales fines (structurent subtilement jardins, clôtures & îlots !)
for f in parcelles:
    for ring in iter_polys(f.get("geometry", {})):
        pts = to_px(ring)
        if len(pts) >= 3:
            dov.line(pts + [pts[0]], fill=(122, 114, 96, 72), width=1)

# 3) Surfaces hydrographiques (Bassin, étangs, prés salés — bordure berge lisible façon carte dessinée)
for f in hydro_surf:
    nat = str(f.get("properties", {}).get("nature", "")).lower()
    if any(k in nat for k in ["marais", "estran", "sal"]):
        col, edge_w, mval = (138, 172, 132, 238), (98, 132, 108, 220), 200
    else:
        col, edge_w, mval = (66, 152, 182, 255), (222, 206, 166, 240), 255
    for ring in iter_polys(f.get("geometry", {})):
        pts = to_px(ring)
        if len(pts) >= 3:
            dov.polygon(pts, fill=col, outline=edge_w)
            dm.polygon(pts, fill=(mval, 0, 0))

# 4) Cours d'eau & crastes très lisibles à l'échelle métrique exacte (berge sable + trait rive + eau turquoise)
for f in hydro_line:
    w_bank  = max(5, int(round(5.2 * PX_PER_M)))
    w_edge  = max(4, int(round(3.6 * PX_PER_M)))
    w_water = max(3, int(round(2.7 * PX_PER_M)))
    w_mask  = max(6, int(round(6.5 * PX_PER_M)))
    for line in iter_lines(f.get("geometry", {})):
        pts = to_px(line)
        if len(pts) >= 2:
            dov.line(pts, fill=(196, 186, 148, 220), width=w_bank)
            dov.line(pts, fill=(44, 102, 128, 245), width=w_edge)
            dov.line(pts, fill=(68, 158, 188, 255), width=w_water)
            dm.line(pts, fill=(255, 0, 0), width=w_mask)

# 4b) Courbes de niveau cartographiques fines (tous les 2 m sur le MNT) + léger relief estompé pour lire dunes & talwegs !
mnt_resized = cv2.resize(mnt_grid.astype(np.float32), (TEX_PX, TEX_PX), interpolation=cv2.INTER_CUBIC)
mnt_smooth = cv2.GaussianBlur(mnt_resized, (0, 0), sigmaX=max(2.0, PX_PER_M * 1.4))
# Relief subtil sur le sol (crêtes sableuses plus chaudes, bas-fonds/crastes plus frais)
gy_m, gx_m = np.gradient(mnt_smooth, 1.0 / PX_PER_M)
slope_mag = np.clip(np.hypot(gx_m, gy_m) * 2.4, 0.0, 1.0)
contour_phase = np.abs(np.mod(mnt_smooth + 1.0, 2.0) - 1.0)
contour_mask = (contour_phase < 0.045) & (slope_mag > 0.04)
if contour_mask.any():
    ov_np = np.array(overlay, dtype=np.uint8)
    # Trait courbe de niveau sépia discret là où aucune route/eau n'est encore posée
    can_draw = contour_mask & (ov_np[:, :, 3] < 160)
    ov_np[can_draw] = np.array([124, 114, 92, 68], dtype=np.uint8)
    overlay = Image.fromarray(ov_np, mode="RGBA")
    dov = ImageDraw.Draw(overlay)

# 5) Routes & pistes forestières ultra-lisibles DA Master Bordeaux (trottoirs clairs, bordure encre, asphalte ardoise, pointillés & passages piétons!)
def road_spec(props):
    nat = str(props.get("nature", "")).lower()
    imp = str(props.get("importance", "5"))
    if "cyclable" in nat:
        return (198, 168, 128, 245), (132, 110, 82, 235), (224, 212, 186, 220), 2.8, 3.6, 4.4, 5.2, False
    if any(k in nat for k in ["chemin", "sentier", "empierr"]):
        return (216, 192, 146, 245), (146, 126, 94, 230), (228, 214, 184, 210), 3.2, 4.1, 4.8, 5.8, False
    if imp in ("1", "2", "3"):
        return (126, 132, 142, 255), (72, 78, 88, 250), (228, 222, 208, 250), 7.2, 8.2, 10.6, 12.0, True
    if imp == "4":
        return (138, 143, 152, 255), (82, 88, 98, 248), (230, 224, 212, 248), 5.8, 6.7, 8.8, 10.2, True
    return (156, 160, 166, 250), (96, 100, 108, 240), (232, 226, 214, 240), 4.4, 5.2, 6.8, 8.0, False

# Passe 1 : trottoirs clairs
for f in routes:
    _, _, sw_c, _, _, wm_sw, wm_m, _ = road_spec(f.get("properties", {}))
    w_sw = max(4, int(round(wm_sw * PX_PER_M)))
    w_m  = max(6, int(round(wm_m * PX_PER_M)))
    for line in iter_lines(f.get("geometry", {})):
        pts = to_px(line)
        if len(pts) >= 2:
            dov.line(pts, fill=sw_c, width=w_sw)
            dm.line(pts, fill=(0, 255, 0), width=w_m)

# Passe 2 : bordures de trottoir sombres (trait Ligne Claire net !)
for f in routes:
    _, curb_c, _, _, wm_curb, _, _, _ = road_spec(f.get("properties", {}))
    w_curb = max(3, int(round(wm_curb * PX_PER_M)))
    for line in iter_lines(f.get("geometry", {})):
        pts = to_px(line)
        if len(pts) >= 2:
            dov.line(pts, fill=curb_c, width=w_curb)

road_cars = []
min_mnt_val_r = float(mnt_grid.min())
gh_r, gw_r = mnt_grid.shape

# Passe 3 : chaussée asphalte ardoise + pointillés blancs + passages piétons + véhicules 3D
for r_idx, f in enumerate(routes):
    fill_c, _, _, wm_in, _, _, _, is_major = road_spec(f.get("properties", {}))
    w_in = max(2, int(round(wm_in * PX_PER_M)))
    for line in iter_lines(f.get("geometry", {})):
        pts = to_px(line)
        if len(pts) >= 2:
            dov.line(pts, fill=fill_c, width=w_in)
            if is_major:
                # Ligne axiale discontinue + passages piétons + pose réaliste de petits véhicules 3D !
                accum_m = 0.0
                for k in range(len(line) - 1):
                    x0, y0 = line[k][0], line[k][1]
                    x1, y1 = line[k + 1][0], line[k + 1][1]
                    seg_len = math.hypot(x1 - x0, y1 - y0)
                    if seg_len < 1.5:
                        continue
                    ux, uy = (x1 - x0) / seg_len, (y1 - y0) / seg_len
                    nx, ny = -uy, ux
                    # Pointillés blancs fins tous les 6 m
                    d = 1.5
                    while d + 2.2 < seg_len:
                        pA = to_px([[x0 + ux * d, y0 + uy * d]])[0]
                        pB = to_px([[x0 + ux * (d + 2.2), y0 + uy * (d + 2.2)]])[0]
                        dov.line([pA, pB], fill=(242, 240, 234, 195), width=max(1, int(round(0.20 * PX_PER_M))))
                        d += 6.0
                    # Passage piéton discret en début de tronçon principal (> 22 m)
                    if k == 0 and seg_len > 22.0:
                        cx_w, cy_w = x0 + ux * 5.0, y0 + uy * 5.0
                        for s_off in (-2.0, -1.0, 0.0, 1.0, 2.0):
                            pxA = to_px([[cx_w + nx * s_off - ux * 1.3, cy_w + ny * s_off - uy * 1.3]])[0]
                            pxB = to_px([[cx_w + nx * s_off + ux * 1.3, cy_w + ny * s_off + uy * 1.3]])[0]
                            dov.line([pxA, pxB], fill=(245, 243, 238, 220), width=max(1, int(round(0.42 * PX_PER_M))))
                    # Voitures 3D espacées naturellement (~48 m, sur la voie de droite)
                    c_d = 14.0 + ((r_idx * 17 + k * 11) % 24)
                    while c_d < seg_len - 10.0 and len(road_cars) < 90:
                        lane_sign = 1.0 if ((len(road_cars) + r_idx) % 2 == 0) else -1.0
                        wx = x0 + ux * c_d + nx * (1.45 * lane_sign)
                        wy = y0 + uy * c_d + ny * (1.45 * lane_sign)
                        if MIN_E + 8 < wx < MAX_E - 8 and MIN_N + 8 < wy < MAX_N - 8:
                            cu = int(np.clip((wx - MIN_E) / CAPTURE_M * (gw_r - 1), 0, gw_r - 1))
                            cv = int(np.clip((MAX_N - wy) / CAPTURE_M * (gh_r - 1), 0, gh_r - 1))
                            gz_c = max(0.0, float(mnt_grid[cv, cu] - min_mnt_val_r)) * RELIEF_SCALE
                            yaw = math.atan2(uy * lane_sign, ux * lane_sign)
                            road_cars.append({
                                "x": round(wx - CENTER_E, 2),
                                "y": round(wy - CENTER_N, 2),
                                "z": round(gz_c, 2),
                                "yaw": round(yaw, 3),
                                "col": (r_idx * 5 + len(road_cars)) % 6,
                            })
                        c_d += 48.0

with open(f"{WORK}/road_cars.json", "w") as fp:
    json.dump(road_cars, fp)

# 6) Emprises bâties (nettoie l'ancienne ombre de l'ortho sous la maison + exclut tout arbre sur les toits!)
for f in buildings_raw:
    for ring in iter_polys(f.get("geometry", {})):
        pts = to_px(ring)
        if len(pts) >= 3:
            dov.polygon(pts, fill=(216, 208, 192, 245))
            dm.polygon(pts, fill=(0, 255, 0))

ground_final = Image.alpha_composite(ground_img.convert("RGBA"), overlay).convert("RGB")
ground_final.save(f"{WORK}/ground_albedo.png")
mask_img.save(f"{WORK}/ground_mask.png")
np.save(f"{WORK}/ground_mask.npy", np.array(mask_img, dtype=np.uint8))
with open(f"{WORK}/buildings_raw.json", "w") as fp:
    json.dump(buildings_raw, fp)

# 3.5 Détection précise des arbres individuels réels par maxima locaux sur la canopée LiDAR HD (0,5 m)
print("Détection des vrais houppiers sur la canopée LiDAR HD (0,5 m)...")
chm = np.clip(mns_grid - mnt_grid, 0.0, 45.0)
chm_smooth = gaussian_filter(chm, sigma=1.4)
# Filtre maxima locaux 11x11 (~5,5 m) -> trouve le centre exact de chaque pin/feuillu réel !
local_max = (chm_smooth == maximum_filter(chm_smooth, size=11)) & (chm_smooth >= 2.8)
ys, xs = np.where(local_max)
mask_np = np.array(mask_img, dtype=np.uint8)
mh, mw, _ = mask_np.shape
gh, gw = chm.shape
min_mnt_val = float(mnt_grid.min())

trees_detected = []
for r, c in zip(ys, xs):
    u = c / (gw - 1)
    v = r / (gh - 1)
    if not (0.015 < u < 0.985 and 0.015 < v < 0.985):
        continue
    mr, mc = int(v * (mh - 1)), int(u * (mw - 1))
    # Vérifie un petit voisinage 3x3 pour ne jamais planter d'arbre sur une route, un toit ou un cours d'eau
    patch = mask_np[max(0, mr-3):min(mh, mr+4), max(0, mc-3):min(mw, mc+4)]
    if patch[:, :, 0].max() > 40 or patch[:, :, 1].max() > 40:
        continue
    h_real = float(chm[r, c])
    if h_real < 2.8:
        continue
    sp_code = int(mask_np[mr, mc, 2])
    if sp_code > 200:
        sp = "pine" if h_real > 11.0 else "oak"
    elif sp_code > 130:
        sp = "oak"
    elif sp_code > 40:
        sp = "pine"
    else:
        sp = "pine" if h_real > 12.5 else ("bush" if h_real < 5.0 else "oak")
    # Estime le rayon réel du houppier depuis la canopée environnante
    rad_px = 5
    sub_chm = chm[max(0, r-rad_px):min(gh, r+rad_px+1), max(0, c-rad_px):min(gw, c+rad_px+1)]
    crown_cov = float((sub_chm > h_real * 0.45).mean())
    crown_r = float(np.clip(2.2 + crown_cov * 5.8 + h_real * 0.14, 2.2, 8.5))
    lx = -HALF_CAP + u * CAPTURE_M
    ly = HALF_CAP - v * CAPTURE_M
    gz = max(0.0, float(mnt_grid[r, c] - min_mnt_val)) * RELIEF_SCALE
    trees_detected.append({
        "x": round(lx, 2),
        "y": round(ly, 2),
        "z": round(gz, 2),
        "h": round(min(28.0, h_real) * RELIEF_SCALE, 2),
        "r": round(crown_r, 2),
        "sp": sp,
    })

with open(f"{WORK}/trees_lidar.json", "w") as fp:
    json.dump(trees_detected, fp)
print(f"Sol HD & {len(trees_detected)} arbres LiDAR réels prêts !")`;

  const cell4Lod2 = `# === 4. RECONSTRUCTION ARCHITECTURALE LoD2 (MULTI-PLANE RANSAC + AXE PRINCIPAL OBB + COULEURS RÉELLES) ===
import json, math
import numpy as np
from PIL import Image
from shapely.geometry import Polygon, MultiPolygon, Point
from shapely.prepared import prep

WORK = "/content/work"
mnt_grid = np.load(f"{WORK}/mnt.npy")
mns_grid = np.load(f"{WORK}/mns.npy")
H_PX, W_PX = mnt_grid.shape
MIN_MNT = float(mnt_grid.min())
HALF_CAP = CAPTURE_M / 2.0

with open(f"{WORK}/buildings_raw.json") as fp:
    buildings_raw = json.load(fp)

def sample_grid(grid, e, n):
    u = np.clip((e - MIN_E) / CAPTURE_M, 0.0, 1.0) * (W_PX - 1)
    v = np.clip((MAX_N - n) / CAPTURE_M, 0.0, 1.0) * (H_PX - 1)
    x0, y0 = int(u), int(v)
    x1, y1 = min(W_PX - 1, x0 + 1), min(H_PX - 1, y0 + 1)
    tx, ty = u - x0, v - y0
    return float(
        (grid[y0, x0]*(1-tx) + grid[y0, x1]*tx)*(1-ty) +
        (grid[y1, x0]*(1-tx) + grid[y1, x1]*tx)*ty
    )

def fit_planes_ransac(pts_xyz, max_planes=4, thresh=0.22, min_inliers=8):
    rem = pts_xyz.copy()
    planes = []
    rng = np.random.default_rng(42)
    for _ in range(max_planes):
        if len(rem) < min_inliers:
            break
        best_inliers = None
        n_pts = len(rem)
        iters = min(75, max(25, n_pts))
        for _it in range(iters):
            idx = rng.choice(n_pts, 3, replace=False)
            p0, p1, p2 = rem[idx[0]], rem[idx[1]], rem[idx[2]]
            normal = np.cross(p1 - p0, p2 - p0)
            if abs(normal[2]) < 1e-4:
                continue
            a = -normal[0] / normal[2]
            b = -normal[1] / normal[2]
            if math.hypot(a, b) > 1.25:
                continue
            c = p0[2] - a * p0[0] - b * p0[1]
            inl = np.abs(rem[:, 2] - (a * rem[:, 0] + b * rem[:, 1] + c)) < thresh
            if best_inliers is None or inl.sum() > best_inliers.sum():
                best_inliers = inl
        if best_inliers is None or int(best_inliers.sum()) < min_inliers:
            break
        sub = rem[best_inliers]
        A = np.column_stack([sub[:, 0], sub[:, 1], np.ones(len(sub))])
        abc, _, _, _ = np.linalg.lstsq(A, sub[:, 2], rcond=None)
        if math.hypot(abc[0], abc[1]) <= 1.25:
            planes.append((float(abc[0]), float(abc[1]), float(abc[2]), int(len(sub))))
        rem = rem[~best_inliers]
    return planes

def classify_roof_mat(props):
    mat = str(props.get("materiaux_de_la_toiture", "")).lower()
    use = str(props.get("usage_1", "")).lower()
    if "ardoise" in mat or mat.startswith("2"):
        return "slate"
    if any(k in mat for k in ["béton", "beton", "zinc", "tôle", "tole"]) or any(k in use for k in ["industriel", "commercial"]):
        return "flat"
    return "terracotta"

def compute_obb_gable_planes(poly_w, cx, cy, eave_h, ridge_rise=1.85):
    """Calcule un vrai toit 2 pans (ou 4 pans) propre aligné sur l'axe long du rectangle englobant minimal."""
    mrr = poly_w.minimum_rotated_rectangle
    rc = list(mrr.exterior.coords)[:-1]
    if len(rc) < 4:
        return []
    e0 = np.array([rc[1][0] - rc[0][0], rc[1][1] - rc[0][1]])
    e1 = np.array([rc[2][0] - rc[1][0], rc[2][1] - rc[1][1]])
    l0, l1 = float(np.linalg.norm(e0)), float(np.linalg.norm(e1))
    if l0 < 1.0 or l1 < 1.0:
        return []
    # Vecteur perpendiculaire au faîtage (direction de pente)
    if l0 >= l1:
        perp = e1 / l1
        half_w = l1 * 0.5
    else:
        perp = e0 / l0
        half_w = l0 * 0.5
    slope = min(0.55, max(0.24, ridge_rise / max(2.2, half_w)))
    ridge_h = eave_h + slope * half_w
    # Deux plans symétriques qui se coupent exactement sur le faîtage : z = ridge_h - slope * |dot(p, perp)|
    p1 = (-slope * perp[0], -slope * perp[1], ridge_h)
    p2 = ( slope * perp[0],  slope * perp[1], ridge_h)
    return [[round(p1[0], 4), round(p1[1], 4), round(p1[2], 3)],
            [round(p2[0], 4), round(p2[1], 4), round(p2[2], 3)]]

lod2_buildings = []
stats = {"ransac_multi": 0, "obb_gable": 0, "flat": 0}

for idx_b, feat in enumerate(buildings_raw):
    geom = feat.get("geometry", {})
    props = feat.get("properties", {})
    rings = []
    if geom.get("type") == "Polygon" and geom.get("coordinates"):
        rings = [geom["coordinates"][0]]
    elif geom.get("type") == "MultiPolygon":
        rings = [p[0] for p in geom.get("coordinates", []) if p]

    roof_mat = classify_roof_mat(props)
    h_attr = props.get("hauteur")
    h_fallback = float(h_attr) if (h_attr is not None and float(h_attr) >= 2.2) else 4.6

    for raw_ring in rings:
        if len(raw_ring) < 4:
            continue
        poly_w = Polygon([(pt[0], pt[1]) for pt in raw_ring]).buffer(0)
        if poly_w.is_empty or poly_w.area < 10.0 or poly_w.area > 60000:
            continue
        if isinstance(poly_w, MultiPolygon):
            poly_w = max(poly_w.geoms, key=lambda g: g.area)
        poly_w = poly_w.simplify(0.25, preserve_topology=True)
        coords = list(poly_w.exterior.coords)[:-1]
        if len(coords) < 3:
            continue

        cx, cy = poly_w.centroid.x, poly_w.centroid.y
        ground_z = sample_grid(mnt_grid, cx, cy)
        base_z = max(0.0, ground_z - MIN_MNT) * RELIEF_SCALE

        # Emprise élargie de +0.35 m pour un vrai débord de toiture (avant-toit girondin!)
        overhang_poly = poly_w.buffer(0.35, join_style=2)
        if isinstance(overhang_poly, MultiPolygon):
            overhang_poly = max(overhang_poly.geoms, key=lambda g: g.area)
        overhang_poly = overhang_poly.simplify(0.25, preserve_topology=True)
        ov_coords = list(overhang_poly.exterior.coords)[:-1]
        if len(ov_coords) < 3:
            ov_coords = coords

        inner = poly_w.buffer(-0.4)
        if inner.is_empty or inner.area < 4.0:
            inner = poly_w
        minx, miny, maxx, maxy = inner.bounds
        p_inner = prep(inner)

        c0 = max(0, int((minx - MIN_E) / CAPTURE_M * (W_PX - 1)))
        c1 = min(W_PX - 1, int((maxx - MIN_E) / CAPTURE_M * (W_PX - 1)) + 1)
        r0 = max(0, int((MAX_N - maxy) / CAPTURE_M * (H_PX - 1)))
        r1 = min(H_PX - 1, int((MAX_N - miny) / CAPTURE_M * (H_PX - 1)) + 1)

        pts = []
        for r in range(r0, r1 + 1):
            n_val = MAX_N - (r / (H_PX - 1)) * CAPTURE_M
            for c in range(c0, c1 + 1):
                e_val = MIN_E + (c / (W_PX - 1)) * CAPTURE_M
                if p_inner.contains(Point(e_val, n_val)):
                    z_rel = float(mns_grid[r, c] - ground_z)
                    if 2.0 <= z_rel <= 50.0:
                        pts.append((e_val - cx, n_val - cy, z_rel))

        eave_h = float(np.percentile([p[2] for p in pts], 28)) if len(pts) >= 8 else h_fallback
        eave_h = float(np.clip(eave_h, 2.8, 36.0))
        ridge_est = float(np.percentile([p[2] for p in pts], 92)) if len(pts) >= 8 else (eave_h + 1.8)

        planes = []
        if len(pts) >= 14 and roof_mat != "flat":
            pts_np = np.array(pts, dtype=np.float32)
            z_med = float(np.median(pts_np[:, 2]))
            pts_np = pts_np[np.abs(pts_np[:, 2] - z_med) < 5.0]
            if len(pts_np) >= 12:
                raw_p = fit_planes_ransac(pts_np, max_planes=4, thresh=0.22, min_inliers=max(7, len(pts_np)//9))
                planes = [[round(p[0], 4), round(p[1], 4), round(p[2], 3)] for p in raw_p]

        if len(planes) >= 2:
            stats["ransac_multi"] += 1
        elif roof_mat != "flat" and poly_w.area >= 24.0:
            # Fallback intelligent : vrai toit 2 pans propre aligné sur l'axe long du bâtiment !
            rise = float(np.clip(ridge_est - eave_h, 1.3, 3.2))
            planes = compute_obb_gable_planes(poly_w, cx, cy, eave_h, ridge_rise=rise)
            stats["obb_gable"] += 1
        else:
            stats["flat"] += 1
            planes = []

        local_ring = [[round(pt[0] - CENTER_E, 2), round(pt[1] - CENTER_N, 2)] for pt in coords]
        local_ov   = [[round(pt[0] - CENTER_E, 2), round(pt[1] - CENTER_N, 2)] for pt in ov_coords]

        # Variation naturelle par maison (4 nuances terre cuite girondine, 2 calcaires)
        tone_var = (idx_b * 7 + int(abs(cx))) % 4

        lod2_buildings.append({
            "ring": local_ring,
            "ov_ring": local_ov,
            "area": round(float(poly_w.area), 1),
            "cx": round(cx - CENTER_E, 2),
            "cy": round(cy - CENTER_N, 2),
            "base_z": round(base_z, 2),
            "eave_h": round(eave_h, 2),
            "roof_mat": roof_mat,
            "tone": int(tone_var),
            "planes": planes,
        })

with open(f"{WORK}/buildings_lod2.json", "w") as fp:
    json.dump(lod2_buildings, fp)

print(f"LoD2 HD prêts : {len(lod2_buildings)} bâtiments -> RANSAC multi-pans: {stats['ransac_multi']} | Gable OBB: {stats['obb_gable']} | Plats: {stats['flat']}")`;

  const cell5Blender = `# === 5. RENDU BLENDER 4.2 CYCLES GPU 0,25 m/px (ARBRES FEUILLAGE + DÉBORDS TOIT + VRAIES OMBRES CYCLES) ===
import os, json, zipfile, shutil, subprocess

blender_script = r'''
import bpy, bmesh, json, math, os, sys
import numpy as np
from mathutils import Vector, Matrix

WORK = "/content/work"
cfg = json.load(open(f"{WORK}/render_cfg.json"))
SPAN_M         = float(cfg["span_m"])
CAPTURE_M      = float(cfg["capture_m"])
RENDER_PX      = int(cfg["render_px"])
ORIENTATIONS   = cfg["orientations"]
RELIEF_SCALE   = float(cfg["relief_scale"])
CYCLES_SAMPLES = int(cfg.get("cycles_samples", 48))
BORDEAUX_DIR   = cfg.get("bordeaux_3d_dir", "")

# 1. Scène Cycles GPU ultra propre
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = 'CYCLES'
scene.cycles.samples = CYCLES_SAMPLES
scene.cycles.use_denoising = True
scene.cycles.max_bounces = 3
scene.cycles.diffuse_bounces = 2
scene.render.resolution_x = RENDER_PX
scene.render.resolution_y = RENDER_PX
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = 'PNG'
scene.render.image_settings.color_depth = '8'
scene.view_settings.view_transform = 'Standard'
scene.view_settings.look = 'None'

prefs = bpy.context.preferences.addons['cycles'].preferences
gpu_found = False
for dev_type in ('OPTIX', 'CUDA'):
    try:
        prefs.compute_device_type = dev_type
        prefs.get_devices()
        for d in prefs.devices:
            if d.type == dev_type:
                d.use = True
                gpu_found = True
        if gpu_found:
            scene.cycles.device = 'GPU'
            print(f"[Blender] Cycles GPU activé ({dev_type}, {CYCLES_SAMPLES} samples)")
            break
    except Exception:
        pass
if not gpu_found:
    scene.cycles.device = 'CPU'
    scene.cycles.samples = min(24, CYCLES_SAMPLES)
    print("[Blender] Mode CPU")

# Monde neutre ciel doux + vrai Soleil directionnel Cycles pour la passe d'ombres portées ray-tracées !
world = bpy.data.worlds.new("World")
scene.world = world
world.use_nodes = True
wn = world.node_tree.nodes
wn.clear()
bg = wn.new("ShaderNodeBackground")
bg.inputs["Color"].default_value = (1.0, 1.0, 1.0, 1.0)
bg.inputs["Strength"].default_value = 0.0   # Fond à 0 pendant la passe Soleil -> DiffDir = pur éclairement solaire ray-tracé !
wo = wn.new("ShaderNodeOutputWorld")
world.node_tree.links.new(bg.outputs["Background"], wo.inputs["Surface"])

sun_data = bpy.data.lights.new("SunCycles", type='SUN')
# Energie = pi => sur surface Lambertienne (1/pi), DiffDir = max(0, dot(N, L)) * visibilite_raytracee dans [0..1] exact !
sun_data.energy = math.pi
sun_data.angle = math.radians(2.2)  # Pénombre franche & architecturale (ombres nettes arbres sur toits + bâtis sur sol)
sun_obj = bpy.data.objects.new("SunCycles", sun_data)
scene.collection.objects.link(sun_obj)
# Soleil astronomique EXACT Gironde (44.79° N, juin, 17h00 heure d'été -> élévation 44.8°, ratio ombre 1:1 !)
# En coordonnées Blender (+X=Est, +Y=Nord, +Z=Haut) : Est=-0.683, Nord=-0.184 (Sud=+0.184), Haut=+0.705
sun_towards = Vector((-0.683, -0.184, 0.705)).normalized()
sun_obj.rotation_euler = (-sun_towards).to_track_quat('-Z', 'Y').to_euler()

# 2. Maillage Terrain MNT (256x256 + encaissement réel des crastes & cours d'eau pour des berges en vrai relief 3D!)
mnt = np.load(f"{WORK}/mnt.npy")
mns = np.load(f"{WORK}/mns.npy")
gmask = np.load(f"{WORK}/ground_mask.npy")
min_mnt = float(mnt.min())
max_z_scene = max(28.0, float((mns.max() - min_mnt) * RELIEF_SCALE + 8.0))
# Sauvegarde max_z_scene exact pour que le shader WebGL calibre ses ombres portées au millimètre !
with open(f"{WORK}/scene_metrics.json", "w") as fp_m:
    json.dump({"max_z_scene": round(max_z_scene, 3)}, fp_m)

SEGS = 256
step_idx = np.linspace(0, mnt.shape[0] - 1, SEGS + 1).astype(int)
mnt_sub = mnt[np.ix_(step_idx, step_idx)]
gm_idx = np.linspace(0, gmask.shape[0] - 1, SEGS + 1).astype(int)
water_sub = gmask[np.ix_(gm_idx, gm_idx, [0])][:, :, 0]
mesh_t = bpy.data.meshes.new("TerrainMNT")
bm = bmesh.new()
half_cap = CAPTURE_M * 0.5
verts_grid = []
for r in range(SEGS + 1):
    y = half_cap - (r / SEGS) * CAPTURE_M
    row_v = []
    for c in range(SEGS + 1):
        x = -half_cap + (c / SEGS) * CAPTURE_M
        carve = 0.85 if water_sub[r, c] > 180 else 0.0
        z = max(0.0, float(mnt_sub[r, c] - min_mnt) * RELIEF_SCALE - carve)
        row_v.append(bm.verts.new((x, y, z)))
    verts_grid.append(row_v)

uv_layer = bm.loops.layers.uv.new("UVMap")
for r in range(SEGS):
    for c in range(SEGS):
        f = bm.faces.new((verts_grid[r][c], verts_grid[r+1][c], verts_grid[r+1][c+1], verts_grid[r][c+1]))
        f.smooth = True
        u0, u1 = c / SEGS, (c + 1) / SEGS
        v0, v1 = 1.0 - r / SEGS, 1.0 - (r + 1) / SEGS
        f.loops[0][uv_layer].uv = (u0, v0)
        f.loops[1][uv_layer].uv = (u0, v1)
        f.loops[2][uv_layer].uv = (u1, v1)
        f.loops[3][uv_layer].uv = (u1, v0)

bm.to_mesh(mesh_t)
bm.free()
obj_t = bpy.data.objects.new("TerrainMNT", mesh_t)
scene.collection.objects.link(obj_t)

mat_ground = bpy.data.materials.new("GroundPainterlyOrtho")
mat_ground.use_nodes = True
nt = mat_ground.node_tree
nt.nodes.clear()
tex = nt.nodes.new("ShaderNodeTexImage")
tex.image = bpy.data.images.load(f"{WORK}/ground_albedo.png")
bsdf = nt.nodes.new("ShaderNodeBsdfDiffuse")
out = nt.nodes.new("ShaderNodeOutputMaterial")
nt.links.new(tex.outputs["Color"], bsdf.inputs["Color"])
nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
obj_t.data.materials.append(mat_ground)

# 3. Matériaux architecturaux DA Master Bordeaux (pierre calcaire fine, tuiles canal, volets girondins, vitrages, portes)
def make_diffuse_mat(name, rgba):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    nt.nodes.clear()
    bsdf = nt.nodes.new("ShaderNodeBsdfDiffuse")
    bsdf.inputs["Color"].default_value = rgba
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return m

def make_wall_mat(name, base_rgba, warm_rgba):
    """Enduit pierre calcaire girondin propre avec micro-grain subtil (les fenêtres & volets sont en VRAIE 3D !)."""
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    nt.nodes.clear()
    tc  = nt.nodes.new("ShaderNodeTexCoord")
    noi = nt.nodes.new("ShaderNodeTexNoise")
    noi.inputs["Scale"].default_value = 0.65
    noi.inputs["Detail"].default_value = 4.0
    nt.links.new(tc.outputs["Object"], noi.inputs["Vector"])
    ramp = nt.nodes.new("ShaderNodeValToRGB")
    ramp.color_ramp.elements[0].position = 0.25
    ramp.color_ramp.elements[0].color = warm_rgba
    ramp.color_ramp.elements[1].position = 0.78
    ramp.color_ramp.elements[1].color = base_rgba
    nt.links.new(noi.outputs["Fac"], ramp.inputs["Fac"])
    bsdf = nt.nodes.new("ShaderNodeBsdfDiffuse")
    nt.links.new(ramp.outputs["Color"], bsdf.inputs["Color"])
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return m

def make_roof_mat(name, col1, col2, tile_scale=2.4):
    """Toiture tuiles canal / ardoises fines avec relief réel en normales Cycles."""
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    nt.nodes.clear()
    tc = nt.nodes.new("ShaderNodeTexCoord")
    brick = nt.nodes.new("ShaderNodeTexBrick")
    brick.offset = 0.5
    brick.inputs["Scale"].default_value = tile_scale
    brick.inputs["Mortar Size"].default_value = 0.032
    brick.inputs["Mortar Smooth"].default_value = 0.015
    brick.inputs["Brick Width"].default_value = 0.28
    brick.inputs["Row Height"].default_value = 0.44
    brick.inputs["Color1"].default_value = col1
    brick.inputs["Color2"].default_value = col2
    brick.inputs["Mortar"].default_value = (col1[0]*0.66, col1[1]*0.66, col1[2]*0.66, 1.0)
    nt.links.new(tc.outputs["Object"], brick.inputs["Vector"])

    bump = nt.nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = 0.22
    bump.inputs["Distance"].default_value = 0.05
    nt.links.new(brick.outputs["Fac"], bump.inputs["Height"])

    bsdf = nt.nodes.new("ShaderNodeBsdfDiffuse")
    nt.links.new(brick.outputs["Color"], bsdf.inputs["Color"])
    nt.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return m

wall_mats = [
    make_wall_mat("WallCream", (0.95, 0.91, 0.83, 1.0), (0.90, 0.85, 0.76, 1.0)),
    make_wall_mat("WallSand",  (0.92, 0.87, 0.78, 1.0), (0.86, 0.80, 0.70, 1.0)),
    make_wall_mat("WallIvory", (0.96, 0.94, 0.88, 1.0), (0.91, 0.88, 0.80, 1.0)),
]
terra_mats = [
    make_roof_mat("Terra0", (0.80, 0.39, 0.23, 1.0), (0.69, 0.31, 0.18, 1.0)),
    make_roof_mat("Terra1", (0.84, 0.47, 0.27, 1.0), (0.72, 0.37, 0.21, 1.0)),
    make_roof_mat("Terra2", (0.73, 0.34, 0.21, 1.0), (0.62, 0.27, 0.17, 1.0)),
    make_roof_mat("Terra3", (0.82, 0.50, 0.30, 1.0), (0.73, 0.41, 0.24, 1.0)),
]
mat_slate    = make_roof_mat("RoofSlate", (0.31, 0.37, 0.46, 1.0), (0.25, 0.31, 0.39, 1.0), tile_scale=2.8)
mat_flat     = make_roof_mat("RoofFlat",  (0.76, 0.74, 0.70, 1.0), (0.70, 0.68, 0.64, 1.0), tile_scale=0.6)
mat_chimney  = make_diffuse_mat("Chimney",   (0.89, 0.85, 0.77, 1.0))
mat_trim     = make_diffuse_mat("StoneTrim", (0.96, 0.93, 0.86, 1.0))
mat_plinth   = make_diffuse_mat("Plinth",    (0.82, 0.78, 0.70, 1.0))
mat_glass    = make_diffuse_mat("WinGlass",  (0.14, 0.23, 0.33, 1.0))
mat_mullion  = make_diffuse_mat("WinFrame",  (0.95, 0.94, 0.90, 1.0))
mat_door     = make_diffuse_mat("DoorWood",  (0.32, 0.23, 0.17, 1.0))
shutter_mats = [
    make_diffuse_mat("ShutBlue",     (0.30, 0.46, 0.59, 1.0)),  # Bleu Bassin d'Arcachon
    make_diffuse_mat("ShutSage",     (0.43, 0.55, 0.43, 1.0)),  # Vert sauge girondin
    make_diffuse_mat("ShutSlate",    (0.36, 0.41, 0.48, 1.0)),  # Gris-bleu ardoise
    make_diffuse_mat("ShutTaupe",    (0.62, 0.54, 0.43, 1.0)),  # Bois / taupe clair
    make_diffuse_mat("ShutBordeaux", (0.50, 0.28, 0.25, 1.0)),  # Rouge basque doux
]

# 4. Bâtiments LoD2 DA Master Bordeaux : VRAIES OUVERTURES 3D (fenêtres, croisillons, volets battants, portes, corniches, faîtages!)
def add_oriented_box(bm_target, center, ux, uy, nx, ny, w, depth, h):
    """Ajoute une boîte 3D orientée sur une façade avec déterminant strictement positif (normales toujours sortantes!)."""
    if (ux * ny - uy * nx) < 0.0:
        nx, ny = -nx, -ny
    rot_m = Matrix((
        (ux * w, nx * depth, 0.0, center[0]),
        (uy * w, ny * depth, 0.0, center[1]),
        (0.0,    0.0,        h,   center[2]),
        (0.0,    0.0,        0.0, 1.0),
    ))
    bmesh.ops.create_cube(bm_target, size=1.0, matrix=rot_m)

if BORDEAUX_DIR and os.path.isdir(BORDEAUX_DIR):
    for fn in os.listdir(BORDEAUX_DIR):
        if fn.lower().endswith(".obj"):
            bpy.ops.wm.obj_import(filepath=os.path.join(BORDEAUX_DIR, fn))
else:
    lod2 = json.load(open(f"{WORK}/buildings_lod2.json"))
    bm_walls    = [bmesh.new(), bmesh.new(), bmesh.new()]
    bm_terras   = [bmesh.new(), bmesh.new(), bmesh.new(), bmesh.new()]
    bm_slate    = bmesh.new()
    bm_flat     = bmesh.new()
    bm_chim     = bmesh.new()
    bm_trim     = bmesh.new()
    bm_plinth   = bmesh.new()
    bm_glass    = bmesh.new()
    bm_mullion  = bmesh.new()
    bm_door     = bmesh.new()
    bm_shutters = [bmesh.new() for _ in range(len(shutter_mats))]

    def eval_roof_z(lx, ly, b):
        dx, dy = lx - b["cx"], ly - b["cy"]
        planes = b["planes"]
        if not planes:
            return b["base_z"] + b["eave_h"] * RELIEF_SCALE
        zs = [a * dx + bb * dy + c for (a, bb, c) in planes]
        z_est = min(zs) if len(zs) >= 2 else zs[0]
        z_clamped = max(b["eave_h"] * 0.68, min(b["eave_h"] + 6.5, z_est))
        return b["base_z"] + z_clamped * RELIEF_SCALE

    def ensure_ccw(pts):
        area2 = 0.0
        n_p = len(pts)
        for ii in range(n_p):
            jj = (ii + 1) % n_p
            area2 += pts[ii][0] * pts[jj][1] - pts[jj][0] * pts[ii][1]
        return pts if area2 >= 0 else list(reversed(pts))

    win_count = 0
    for b_idx, b in enumerate(lod2):
        ring = ensure_ccw(b["ring"])
        ov   = ensure_ccw(b.get("ov_ring", ring))
        n = len(ring)
        if n < 3:
            continue
        z_ground = b["base_z"]
        z_bot = z_ground - 1.5
        wall_top_zs = [eval_roof_z(pt[0], pt[1], b) for pt in ring]

        # 4.1 Murs verticaux nets + soubassement pierre
        bmw = bm_walls[(b["tone"] + b_idx) % len(bm_walls)]
        bot_v = [bmw.verts.new((pt[0], pt[1], z_bot)) for pt in ring]
        top_v = [bmw.verts.new((pt[0], pt[1], wall_top_zs[i])) for i, pt in enumerate(ring)]
        for i in range(n):
            j = (i + 1) % n
            try:
                bmw.faces.new((bot_v[i], bot_v[j], top_v[j], top_v[i]))
            except ValueError:
                pass

        # 4.2 VRAIES OUVERTURES 3D SUR CHAQUE FAÇADE (fenêtres encadrées, croisillons, volets battants, portes, soubassement!)
        is_modern = (b["roof_mat"] == "flat")
        bm_sh = bm_shutters[(b_idx * 3 + b["tone"]) % len(bm_shutters)]
        # Repère la plus longue façade pour placer la porte d'entrée au RDC
        edge_lens = [math.hypot(ring[(i+1)%n][0] - ring[i][0], ring[(i+1)%n][1] - ring[i][1]) for i in range(n)]
        longest_edge = int(np.argmax(edge_lens)) if edge_lens else 0

        if b.get("area", 0) >= 18.0:
            for i in range(n):
                j = (i + 1) % n
                x0, y0 = ring[i][0], ring[i][1]
                x1, y1 = ring[j][0], ring[j][1]
                elen = edge_lens[i]
                if elen < 2.2:
                    continue
                ux, uy = (x1 - x0) / elen, (y1 - y0) / elen
                # Pour un anneau CCW, la normale sortante exacte est (uy, -ux) !
                nx, ny = uy, -ux
                z_wall_min = min(wall_top_zs[i], wall_top_zs[j])
                usable_h = z_wall_min - z_ground

                # Soubassement calcaire fin en pied de mur
                mid_x, mid_y = (x0 + x1) * 0.5, (y0 + y1) * 0.5
                add_oriented_box(bm_plinth, (mid_x + nx * 0.03, mid_y + ny * 0.03, z_ground + 0.24), ux, uy, nx, ny, elen + 0.04, 0.07, 0.48)

                if elen < 2.7 or usable_h < 2.35:
                    continue

                floor_h = 2.80 * RELIEF_SCALE
                n_floors = max(1, min(6, int((usable_h - 0.35) // floor_h) if usable_h >= floor_h + 0.5 else 1))
                margin = 0.82
                span_w = elen - 2.0 * margin
                if span_w < 0.7:
                    continue
                bay_step = 2.65 if is_modern else 2.30
                n_bays = max(1, int(round(span_w / bay_step)) + (1 if span_w >= bay_step * 0.85 else 0))
                if n_bays == 1:
                    bay_ts = [0.5]
                else:
                    bay_ts = [(margin + (k / (n_bays - 1)) * span_w) / elen for k in range(n_bays)]

                door_bay = (n_bays // 2) if (i == longest_edge and not is_modern) else -1

                for fl in range(n_floors):
                    z_fl = z_ground + fl * floor_h
                    if is_modern:
                        win_w, win_h = min(1.75, span_w * 0.72), 1.38 * RELIEF_SCALE
                        win_z_mid = z_fl + 1.55 * RELIEF_SCALE
                    else:
                        win_w, win_h = 0.98, 1.32 * RELIEF_SCALE
                        win_z_mid = z_fl + 1.52 * RELIEF_SCALE

                    if win_z_mid + win_h * 0.5 + 0.28 > z_wall_min:
                        continue

                    for b_k, t_val in enumerate(bay_ts):
                        bx = x0 + (x1 - x0) * t_val
                        by = y0 + (y1 - y0) * t_val

                        # Porte d'entrée 3D au rez-de-chaussée sur la façade principale
                        if fl == 0 and b_k == door_bay:
                            door_h = 2.12 * RELIEF_SCALE
                            dz = z_ground + door_h * 0.5
                            add_oriented_box(bm_trim, (bx + nx * 0.05, by + ny * 0.05, dz + 0.04), ux, uy, nx, ny, 1.18, 0.11, door_h + 0.12)
                            add_oriented_box(bm_door, (bx + nx * 0.08, by + ny * 0.08, dz), ux, uy, nx, ny, 0.94, 0.07, door_h)
                            continue

                        win_count += 1
                        # Appui & linteau pierre saillants (+0.12 m -> vraie ombre portée Cycles !)
                        add_oriented_box(bm_trim, (bx + nx * 0.07, by + ny * 0.07, win_z_mid - win_h * 0.5 - 0.05), ux, uy, nx, ny, win_w + 0.22, 0.16, 0.11)
                        add_oriented_box(bm_trim, (bx + nx * 0.05, by + ny * 0.05, win_z_mid + win_h * 0.5 + 0.06), ux, uy, nx, ny, win_w + 0.18, 0.12, 0.12)
                        # Encadrement pierre latéral
                        add_oriented_box(bm_trim, (bx - ux * (win_w * 0.5 + 0.05) + nx * 0.04, by - uy * (win_w * 0.5 + 0.05) + ny * 0.04, win_z_mid), ux, uy, nx, ny, 0.10, 0.09, win_h)
                        add_oriented_box(bm_trim, (bx + ux * (win_w * 0.5 + 0.05) + nx * 0.04, by + uy * (win_w * 0.5 + 0.05) + ny * 0.04, win_z_mid), ux, uy, nx, ny, 0.10, 0.09, win_h)
                        # Vitre sombre bleu-ardoise en retrait dans l'encadrement
                        add_oriented_box(bm_glass, (bx + nx * 0.025, by + ny * 0.025, win_z_mid), ux, uy, nx, ny, win_w, 0.05, win_h)
                        # Croisillons blancs fins (meneau vertical + traverse horizontale)
                        add_oriented_box(bm_mullion, (bx + nx * 0.052, by + ny * 0.052, win_z_mid), ux, uy, nx, ny, 0.06, 0.03, win_h)
                        add_oriented_box(bm_mullion, (bx + nx * 0.052, by + ny * 0.052, win_z_mid + 0.06), ux, uy, nx, ny, win_w, 0.03, 0.055)

                        # Volets battants 3D ouverts de chaque côté (signature Gironde / Bassin d'Arcachon !)
                        if not is_modern:
                            sh_w = 0.42
                            sh_off = win_w * 0.5 + 0.08 + sh_w * 0.5
                            add_oriented_box(bm_sh, (bx - ux * sh_off + nx * 0.075, by - uy * sh_off + ny * 0.075, win_z_mid), ux, uy, nx, ny, sh_w, 0.07, win_h * 0.98)
                            add_oriented_box(bm_sh, (bx + ux * sh_off + nx * 0.075, by + uy * sh_off + ny * 0.075, win_z_mid), ux, uy, nx, ny, sh_w, 0.07, win_h * 0.98)

        # 4.3 Toiture LoD2 avec vrai débord (+0.38 m), bandeau de rive, faîtage 3D & cheminée
        if b["roof_mat"] == "slate":
            bmr = bm_slate
        elif b["roof_mat"] == "flat":
            bmr = bm_flat
        else:
            bmr = bm_terras[b["tone"] % 4]

        m_ov = len(ov)
        ov_top_zs = [eval_roof_z(pt[0], pt[1], b) + 0.14 for pt in ov]
        ov_bot_zs = [z - 0.24 for z in ov_top_zs]

        rv_top = [bmr.verts.new((pt[0], pt[1], ov_top_zs[i])) for i, pt in enumerate(ov)]
        rv_bot = [bmr.verts.new((pt[0], pt[1], ov_bot_zs[i])) for i, pt in enumerate(ov)]
        for i in range(m_ov):
            j = (i + 1) % m_ov
            try:
                bmr.faces.new((rv_bot[i], rv_bot[j], rv_top[j], rv_top[i]))
            except ValueError:
                pass

        if len(b["planes"]) >= 2:
            z_center = eval_roof_z(b["cx"], b["cy"], b) + 0.16
            cv = bmr.verts.new((b["cx"], b["cy"], z_center))
            for i in range(m_ov):
                j = (i + 1) % m_ov
                mx = (ov[i][0] + ov[j][0]) * 0.5
                my = (ov[i][1] + ov[j][1]) * 0.5
                mz = eval_roof_z(mx, my, b) + 0.14
                mv = bmr.verts.new((mx, my, mz))
                try:
                    bmr.faces.new((rv_top[i], mv, cv))
                    bmr.faces.new((mv, rv_top[j], cv))
                except ValueError:
                    pass
            # Souche de cheminée avec chapeau terre cuite sur les maisons > 60 m²
            if b.get("area", 0) >= 60.0 and (b["tone"] % 2 == 0):
                ch_x = b["cx"] + 1.05
                ch_y = b["cy"] - 0.65
                ch_z0 = eval_roof_z(ch_x, ch_y, b) - 0.25
                mat_ch = Matrix.Translation((ch_x, ch_y, ch_z0 + 0.82)) @ Matrix.Diagonal((0.68, 0.56, 1.48, 1.0))
                bmesh.ops.create_cube(bm_chim, size=1.0, matrix=mat_ch)
                mat_cap = Matrix.Translation((ch_x, ch_y, ch_z0 + 1.60)) @ Matrix.Diagonal((0.82, 0.70, 0.12, 1.0))
                bmesh.ops.create_cube(bm_trim, size=1.0, matrix=mat_cap)
        else:
            try:
                bmr.faces.new(rv_top)
            except ValueError:
                pass

    def link_bmesh(bm_obj, name, mat):
        if len(bm_obj.verts) == 0:
            bm_obj.free()
            return
        m = bpy.data.meshes.new(name)
        bm_obj.normal_update()
        bm_obj.to_mesh(m)
        bm_obj.free()
        o = bpy.data.objects.new(name, m)
        o.data.materials.append(mat)
        scene.collection.objects.link(o)

    for i, bmw in enumerate(bm_walls):
        link_bmesh(bmw, f"Walls_{i}", wall_mats[i])
    for i, bmt in enumerate(bm_terras):
        link_bmesh(bmt, f"RoofsTerra_{i}", terra_mats[i])
    link_bmesh(bm_slate,   "RoofsSlate", mat_slate)
    link_bmesh(bm_flat,    "RoofsFlat",  mat_flat)
    link_bmesh(bm_chim,    "Chimneys",   mat_chimney)
    link_bmesh(bm_trim,    "StoneTrim",  mat_trim)
    link_bmesh(bm_plinth,  "Plinths",    mat_plinth)
    link_bmesh(bm_glass,   "WinGlass",   mat_glass)
    link_bmesh(bm_mullion, "WinFrames",  mat_mullion)
    link_bmesh(bm_door,    "Doors",      mat_door)
    for i, bms in enumerate(bm_shutters):
        link_bmesh(bms, f"Shutters_{i}", shutter_mats[i])
    print(f"[Blender] {len(lod2)} bâtiments LoD2 DA Master générés ({win_count} vraies fenêtres 3D + volets battants + portes)!")

# 4b. Petits véhicules 3D stylisés sur les grands axes (signature DA Master Bordeaux)
car_colors = [
    make_diffuse_mat("CarWhite",  (0.92, 0.91, 0.88, 1.0)),
    make_diffuse_mat("CarSlate",  (0.32, 0.38, 0.45, 1.0)),
    make_diffuse_mat("CarRed",    (0.74, 0.24, 0.22, 1.0)),
    make_diffuse_mat("CarBlue",   (0.24, 0.42, 0.60, 1.0)),
    make_diffuse_mat("CarSilver", (0.70, 0.72, 0.74, 1.0)),
    make_diffuse_mat("CarSand",   (0.76, 0.68, 0.52, 1.0)),
]
road_cars_path = f"{WORK}/road_cars.json"
if os.path.exists(road_cars_path):
    cars_data = json.load(open(road_cars_path))
    bm_cars = [bmesh.new() for _ in range(len(car_colors))]
    bm_car_glass = bmesh.new()
    for c_item in cars_data:
        cx_c, cy_c, cz_c, yaw = c_item["x"], c_item["y"], c_item["z"], c_item["yaw"]
        ux, uy = math.cos(yaw), math.sin(yaw)
        nx, ny = -uy, ux
        bm_cb = bm_cars[c_item["col"] % len(bm_cars)]
        # Bas de caisse (4.1 m x 1.75 m x 0.78 m) + habitacle supérieur (2.15 m x 1.50 m x 0.62 m)
        add_oriented_box(bm_cb, (cx_c, cy_c, cz_c + 0.52), ux, uy, nx, ny, 4.10, 1.75, 0.78)
        add_oriented_box(bm_car_glass, (cx_c - ux * 0.22, cy_c - uy * 0.22, cz_c + 1.15), ux, uy, nx, ny, 2.25, 1.52, 0.54)
        add_oriented_box(bm_cb, (cx_c - ux * 0.25, cy_c - uy * 0.25, cz_c + 1.46), ux, uy, nx, ny, 1.95, 1.44, 0.14)
    for i, bmc in enumerate(bm_cars):
        if len(bmc.verts) > 0:
            mc = bpy.data.meshes.new(f"Cars_{i}")
            bmc.normal_update()
            bmc.to_mesh(mc)
            bmc.free()
            oc = bpy.data.objects.new(f"Cars_{i}", mc)
            oc.data.materials.append(car_colors[i])
            scene.collection.objects.link(oc)
        else:
            bmc.free()
    if len(bm_car_glass.verts) > 0:
        mcg = bpy.data.meshes.new("CarGlass")
        bm_car_glass.normal_update()
        bm_car_glass.to_mesh(mcg)
        bm_car_glass.free()
        ocg = bpy.data.objects.new("CarGlass", mcg)
        ocg.data.materials.append(mat_glass)
        scene.collection.objects.link(ocg)
    else:
        bm_car_glass.free()
    print(f"[Blender] {len(cars_data)} véhicules 3D posés sur la voirie.")

# 5. VRAIS ARBRES BOTANIQUES HAUTE FINESSE (PINS MARITIMES EN PLATEAUX PARASOL + FEUILLUS MULTI-HOUPPIERS, 160-185 TOUFFES FINES!)
mat_bark_pine = make_diffuse_mat("BarkPine", (0.48, 0.28, 0.19, 1.0))  # Écorce rouge-brun Pin maritime !
mat_bark_oak  = make_diffuse_mat("BarkOak",  (0.32, 0.25, 0.19, 1.0))  # Écorce brun-gris Chêne

pine_mats = [
    make_diffuse_mat("PineDeep", (0.12, 0.27, 0.19, 1.0)),  # Dessous de plateau d'aiguilles (vert sapin sombre)
    make_diffuse_mat("PineMid",  (0.20, 0.40, 0.24, 1.0)),  # Cœur Pin maritime atlantique
    make_diffuse_mat("PineSun",  (0.34, 0.52, 0.27, 1.0)),  # Cime ensoleillée olive-pin
]
oak_mats = [
    make_diffuse_mat("OakDeep",  (0.19, 0.36, 0.18, 1.0)),  # Ombre intérieure feuillus
    make_diffuse_mat("OakMid",   (0.32, 0.52, 0.22, 1.0)),  # Feuillage chêne/jardin lumineux
    make_diffuse_mat("OakSun",   (0.49, 0.65, 0.26, 1.0)),  # Touffes hautes ensoleillées
]
bush_mats = [
    make_diffuse_mat("BushDeep", (0.21, 0.38, 0.19, 1.0)),
    make_diffuse_mat("BushMid",  (0.34, 0.52, 0.23, 1.0)),
    make_diffuse_mat("BushSun",  (0.46, 0.62, 0.27, 1.0)),
]

def add_tapered_limb(bm, p0, p1, r0, r1, segs=6):
    """Ajoute un segment de tronc ou de branche charpentière orienté exactement de p0 vers p1."""
    vec = p1 - p0
    length = vec.length
    if length < 1e-4:
        return
    mid = (p0 + p1) * 0.5
    quat = vec.normalized().to_track_quat('Z', 'Y')
    mat = Matrix.Translation(mid) @ quat.to_matrix().to_4x4()
    ret = bmesh.ops.create_cone(bm, cap_ends=True, segments=segs, radius1=r0, radius2=r1, depth=length, matrix=mat)
    seen_f = set()
    for v in ret["verts"]:
        for f in v.link_faces:
            if f not in seen_f:
                seen_f.add(f)
                f.material_index = 0
                f.smooth = True

def add_leaf_sprig(bm, pos, sx, sy, sz, rot_m, mat_slot, pad_center, vert_pad_map):
    """Ajoute une fine plaquette/touffe de feuillage irrégulière (diamant 5 pans aplati, JAMAIS de grosse boule !)."""
    ret = bmesh.ops.create_cone(bm, cap_ends=True, segments=5, radius1=1.0, radius2=0.35, depth=0.85)
    seen_f = set()
    for v in ret["verts"]:
        p = Vector((v.co.x * sx, v.co.y * sy, v.co.z * sz))
        v.co = (rot_m @ p) + pos
        vert_pad_map[v] = pad_center
        for f in v.link_faces:
            if f not in seen_f:
                seen_f.add(f)
                f.material_index = mat_slot
                f.smooth = True

def build_fine_botanical_tree(name, species, seed=1):
    """
    Construit un arbre botanique haute finesse pour rendu 0,125 m/px :
    - Pin maritime : long tronc rouge-brun légèrement courbé + 5-6 branches charpentières visibles + 5 plateaux parasol aérés (~165 plaquettes fines d'aiguilles !)
    - Chêne / Feuillus : tronc ramifié + 8 sous-houppiers distincts (~180 touffes fines de feuilles) avec normales par sous-houppier !
    """
    rng = np.random.default_rng(seed)
    bm = bmesh.new()
    vert_pad_map = {}

    if species == "pine":
        # 1) Tronc Pin maritime élancé (68% nu) avec légère courbure naturelle au vent d'ouest
        lean_x = float(rng.uniform(-0.04, 0.04))
        lean_y = float(rng.uniform(-0.04, 0.04))
        p_base = Vector((0.0, 0.0, 0.0))
        p_mid  = Vector((lean_x * 0.55, lean_y * 0.55, 0.36))
        p_top  = Vector((lean_x, lean_y, 0.72))
        add_tapered_limb(bm, p_base, p_mid, 0.038, 0.028, segs=7)
        add_tapered_limb(bm, p_mid,  p_top, 0.028, 0.017, segs=7)

        # 2) 5 à 6 branches charpentières s'ouvrant en parasol vers des plateaux d'aiguilles distincts
        n_pads = 6
        pads = []
        # Plateau sommital principal
        pads.append((Vector((lean_x, lean_y, 0.90)), 0.25, 0.085, 34))
        for k in range(n_pads - 1):
            ang = (k / (n_pads - 1)) * math.tau + float(rng.uniform(-0.28, 0.28))
            dist_r = float(rng.uniform(0.22, 0.36))
            pz = float(rng.uniform(0.68, 0.85))
            start_z = pz - float(rng.uniform(0.11, 0.17))
            p_fork = Vector((lean_x * (start_z / 0.72), lean_y * (start_z / 0.72), start_z))
            p_end  = Vector((lean_x + math.cos(ang) * dist_r, lean_y + math.sin(ang) * dist_r, pz))
            add_tapered_limb(bm, p_fork, p_end, 0.014, 0.007, segs=5)
            pads.append((p_end + Vector((0.0, 0.0, 0.03)), float(rng.uniform(0.17, 0.24)), float(rng.uniform(0.06, 0.085)), 27))

        # 3) ~170 fines plaquettes d'aiguilles réparties en plateaux horizontaux aérés (3 tons de vert pin!)
        for pad_c, pad_r, pad_h, n_sprigs in pads:
            for s in range(n_sprigs):
                ang = (s / n_sprigs) * math.tau * 2.39996 + float(rng.uniform(-0.25, 0.25))
                rr = math.sqrt(float(rng.uniform(0.02, 1.0))) * pad_r
                z_norm = (1.0 - (rr / max(0.05, pad_r)) ** 1.6) * 0.8 + float(rng.uniform(-0.25, 0.35))
                pos = pad_c + Vector((math.cos(ang) * rr, math.sin(ang) * rr, (z_norm - 0.35) * pad_h))
                sx = float(rng.uniform(0.048, 0.084))
                sy = float(rng.uniform(0.042, 0.076))
                sz = float(rng.uniform(0.016, 0.030))
                rot = Matrix.Rotation(float(rng.uniform(0, math.tau)), 3, 'Z') @ Matrix.Rotation(float(rng.uniform(-0.32, 0.32)), 3, 'X')
                mat_slot = 3 if z_norm > 0.62 else (2 if z_norm > 0.25 else 1)
                add_leaf_sprig(bm, pos, sx, sy, sz, rot, mat_slot, pad_c, vert_pad_map)

        bark_m, fol_mats = mat_bark_pine, pine_mats

    elif species == "oak":
        # 1) Tronc feuillu court + 4 branches charpentières visibles
        p_base = Vector((0.0, 0.0, 0.0))
        p_fork = Vector((0.0, 0.0, 0.34))
        add_tapered_limb(bm, p_base, p_fork, 0.052, 0.034, segs=7)

        # 2) 8 sous-houppiers feuillus en grappes botaniques (volume sculpté multi-lobes, ZÉRO sphère unique!)
        sub_crowns = [(Vector((0.0, 0.0, 0.80)), 0.23, 28)]
        for k in range(7):
            ang = (k / 7.0) * math.tau + float(rng.uniform(-0.25, 0.25))
            dist_r = float(rng.uniform(0.16, 0.31))
            cz = float(rng.uniform(0.46, 0.72))
            p_end = Vector((math.cos(ang) * dist_r, math.sin(ang) * dist_r, cz))
            if k < 4:
                add_tapered_limb(bm, p_fork, p_end * 0.85, 0.020, 0.010, segs=5)
            sub_crowns.append((p_end, float(rng.uniform(0.16, 0.23)), 22))

        # 3) ~182 fines touffes de feuilles à 3 tons (ombre -> vert feuille -> cime dorée)
        for sc_c, sc_r, n_sprigs in sub_crowns:
            for s in range(n_sprigs):
                u_s = float(rng.uniform(-1.0, 1.0))
                theta = float(rng.uniform(0, math.tau))
                rad = (float(rng.uniform(0.25, 1.0)) ** 0.5) * sc_r
                xy_f = math.sqrt(max(0.0, 1.0 - u_s * u_s))
                pos = sc_c + Vector((math.cos(theta) * xy_f * rad, math.sin(theta) * xy_f * rad, u_s * rad * 0.88))
                sx = float(rng.uniform(0.048, 0.082))
                sy = float(rng.uniform(0.044, 0.078))
                sz = float(rng.uniform(0.028, 0.052))
                rot = Matrix.Rotation(float(rng.uniform(0, math.tau)), 3, 'Z') @ Matrix.Rotation(float(rng.uniform(-0.6, 0.6)), 3, 'X')
                mat_slot = 3 if (pos.z > 0.68 and u_s > 0.05) else (2 if u_s > -0.25 else 1)
                add_leaf_sprig(bm, pos, sx, sy, sz, rot, mat_slot, sc_c, vert_pad_map)

        bark_m, fol_mats = mat_bark_oak, oak_mats

    else:
        # Arbuste / haie de jardin fin (3 sous-touffes, ~72 feuilles fines)
        sub_crowns = [
            (Vector((0.0, 0.0, 0.44)), 0.22, 26),
            (Vector((0.15, -0.10, 0.34)), 0.18, 22),
            (Vector((-0.14, 0.12, 0.36)), 0.18, 22),
        ]
        for sc_c, sc_r, n_sprigs in sub_crowns:
            for s in range(n_sprigs):
                u_s = float(rng.uniform(-0.9, 1.0))
                theta = float(rng.uniform(0, math.tau))
                rad = (float(rng.uniform(0.2, 1.0)) ** 0.5) * sc_r
                xy_f = math.sqrt(max(0.0, 1.0 - u_s * u_s))
                pos = sc_c + Vector((math.cos(theta) * xy_f * rad, math.sin(theta) * xy_f * rad, u_s * rad * 0.78))
                sx = float(rng.uniform(0.048, 0.078))
                sy = float(rng.uniform(0.044, 0.075))
                sz = float(rng.uniform(0.028, 0.048))
                rot = Matrix.Rotation(float(rng.uniform(0, math.tau)), 3, 'Z') @ Matrix.Rotation(float(rng.uniform(-0.5, 0.5)), 3, 'X')
                mat_slot = 3 if u_s > 0.35 else (2 if u_s > -0.2 else 1)
                add_leaf_sprig(bm, pos, sx, sy, sz, rot, mat_slot, sc_c, vert_pad_map)

        bark_m, fol_mats = mat_bark_oak, bush_mats

    # Pré-calcule le centre de sous-houppier par index de sommet avant bm.to_mesh()
    bm.verts.ensure_lookup_table()
    pad_centers_by_vidx = [vert_pad_map.get(v, Vector((0.0, 0.0, 0.6))) for v in bm.verts]

    mesh = bpy.data.meshes.new(name)
    bm.normal_update()
    bm.to_mesh(mesh)
    bm.free()
    mesh.materials.append(bark_m)
    for fm in fol_mats:
        mesh.materials.append(fm)

    # Normales botaniques orientées vers l'extérieur de CHAQUE plateau/sous-houppier (volume Ligne Claire / Gouache ultra fin!)
    custom_normals = [Vector((0.0, 0.0, 1.0))] * len(mesh.loops)
    for poly in mesh.polygons:
        for li in poly.loop_indices:
            vidx = mesh.loops[li].vertex_index
            v = mesh.vertices[vidx]
            if poly.material_index >= 1:
                pc = pad_centers_by_vidx[vidx]
                out_dir = v.co - pc
                out_dir.z = max(out_dir.z * 1.25, -0.18)
                if out_dir.length > 1e-4:
                    out_dir.normalize()
                else:
                    out_dir = Vector((0.0, 0.0, 1.0))
                custom_normals[li] = (out_dir * 0.72 + v.normal * 0.28).normalized()
            else:
                custom_normals[li] = v.normal.copy()
    mesh.normals_split_custom_set(custom_normals)
    return mesh

tree_protos = {
    "pine": [build_fine_botanical_tree(f"PineFine_{k}", "pine", seed=101 + k * 17) for k in range(4)],
    "oak":  [build_fine_botanical_tree(f"OakFine_{k}",  "oak",  seed=203 + k * 19) for k in range(4)],
    "bush": [build_fine_botanical_tree(f"BushFine_{k}", "bush", seed=307 + k * 23) for k in range(2)],
}

trees_list = json.load(open(f"{WORK}/trees_lidar.json"))
trees_col = bpy.data.collections.new("TreesBotanicalFine")
scene.collection.children.link(trees_col)
rng_t = np.random.default_rng(77)

for i, tr in enumerate(trees_list):
    sp = tr["sp"]
    protos = tree_protos.get(sp, tree_protos["oak"])
    mesh_p = protos[i % len(protos)]
    o = bpy.data.objects.new(f"T_{i}", mesh_p)
    trees_col.objects.link(o)
    o.location = (tr["x"], tr["y"], tr["z"] - 0.25)
    o.rotation_euler = (0.0, 0.0, float(rng_t.uniform(0, math.tau)))
    # Proportions botaniques fidèles : Pin maritime plus élancé, Chêne plus ample
    if sp == "pine":
        xy_scale = max(4.2, min(11.5, tr["r"] * 1.85))
        z_scale  = max(6.5, tr["h"] * 1.05)
    elif sp == "oak":
        xy_scale = max(3.8, min(11.0, tr["r"] * 1.90))
        z_scale  = max(4.2, tr["h"])
    else:
        xy_scale = max(2.2, min(5.5, tr["r"] * 1.45))
        z_scale  = max(2.0, tr["h"] * 0.95)
    o.scale = (xy_scale, xy_scale, z_scale)

print(f"[Blender] {len(trees_list)} arbres botaniques haute finesse (165-182 touffes/arbre + branches visibles) instanciés.")

# 6. Passes Cycles GPU : DiffCol (Albedo), Normal (RAW), AO (RAW), Position (RAW), DiffDir (VRAIES OMBRES PORTÉES RAY-TRACÉES!)
vl = scene.view_layers[0]
vl.use_pass_diffuse_color = True
vl.use_pass_diffuse_direct = True
vl.use_pass_normal = True
vl.use_pass_ambient_occlusion = True
vl.use_pass_position = True

scene.use_nodes = True
tree = scene.node_tree

# Caméra orthographique isométrique PLEIN CADRE (ortho_scale = SPAN_M = 512 m exact -> 0,25 m/px !)
cam_data = bpy.data.cameras.new("IsoCam")
cam_data.type = 'ORTHO'
cam_data.ortho_scale = SPAN_M
cam_data.clip_start = 5.0
cam_data.clip_end = CAPTURE_M * 6.0
cam_obj = bpy.data.objects.new("IsoCam", cam_data)
scene.collection.objects.link(cam_obj)
scene.camera = cam_obj

AZ_MAP = {"SE": 45.0, "NE": 135.0, "SO": -45.0, "NO": -135.0, "PLAN": 0.0}
ELEV_ISO = 35.264

os.makedirs(f"{WORK}/pack", exist_ok=True)

def configure_raw_png_output(fo_node):
    """Force l'écriture PNG en RAW linéaire (zéro encodage gamma sRGB sur les normales/altitudes/ombres!)."""
    fo_node.format.file_format = 'PNG'
    fo_node.format.color_depth = '8'
    fo_node.format.color_management = 'OVERRIDE'
    fo_node.format.view_settings.view_transform = 'Raw'
    fo_node.format.view_settings.look = 'None'

for orient in ORIENTATIONS:
    az_deg = AZ_MAP.get(orient, 45.0)
    el_deg = 89.5 if orient == "PLAN" else ELEV_ISO
    az = math.radians(az_deg)
    el = math.radians(el_deg)
    dist = CAPTURE_M * 2.2
    horiz = math.cos(el) * dist
    cam_pos = Vector((math.sin(az) * horiz, -math.cos(az) * horiz, math.sin(el) * dist))
    cam_obj.location = cam_pos
    direction = Vector((0.0, 0.0, 4.0)) - cam_pos
    cam_obj.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()

    tree.nodes.clear()
    rl = tree.nodes.new("CompositorNodeRLayers")

    # 1) ALBEDO pur (sRGB standard) -> {orient}_albedo.png
    fo_alb = tree.nodes.new("CompositorNodeOutputFile")
    fo_alb.base_path = f"{WORK}/pack"
    fo_alb.format.file_format = 'PNG'
    fo_alb.file_slots[0].path = f"{orient}_albedo_"
    tree.links.new(rl.outputs["DiffCol"], fo_alb.inputs[0])

    # 2) NORMALES monde en RAW linéaire, axes WebGL (R=Est/+X, G=Haut/+Z, B=Sud/-Y) -> {orient}_normal.png
    sep_n = tree.nodes.new("CompositorNodeSeparateXYZ")
    cmb_n = tree.nodes.new("CompositorNodeCombineColor")
    tree.links.new(rl.outputs["Normal"], sep_n.inputs[0])
    for out_idx, bl_idx, scale in ((0, 0, 0.5), (1, 2, 0.5), (2, 1, -0.5)):
        mul = tree.nodes.new("CompositorNodeMath")
        mul.operation = 'MULTIPLY_ADD'
        mul.inputs[1].default_value = scale
        mul.inputs[2].default_value = 0.5
        tree.links.new(sep_n.outputs[bl_idx], mul.inputs[0])
        tree.links.new(mul.outputs[0], cmb_n.inputs[out_idx])
    fo_nrm = tree.nodes.new("CompositorNodeOutputFile")
    fo_nrm.base_path = f"{WORK}/pack"
    configure_raw_png_output(fo_nrm)
    fo_nrm.file_slots[0].path = f"{orient}_normal_"
    tree.links.new(cmb_n.outputs[0], fo_nrm.inputs[0])

    # 3) HEIGHT (R) + CYCLES AO (G) + VRAIE PASSE D'OMBRES RAY-TRACÉES CYCLES (B) en RAW linéaire -> {orient}_height_ao.png
    sep_p = tree.nodes.new("CompositorNodeSeparateXYZ")
    tree.links.new(rl.outputs["Position"], sep_p.inputs[0])
    div_h = tree.nodes.new("CompositorNodeMath")
    div_h.operation = 'DIVIDE'
    div_h.use_clamp = True
    div_h.inputs[1].default_value = max_z_scene
    tree.links.new(sep_p.outputs[2], div_h.inputs[0])

    # Convertit DiffDir (soleil seul, énergie=pi, monde=0) en max(0, dot(N, L_cycles)) * visibilité ray-tracée [0..1] exact !
    dir_bw = tree.nodes.new("CompositorNodeRGBToBW")
    tree.links.new(rl.outputs["DiffDir"], dir_bw.inputs[0])
    dir_scale = tree.nodes.new("CompositorNodeMath")
    dir_scale.operation = 'MULTIPLY'
    dir_scale.use_clamp = True
    dir_scale.inputs[1].default_value = 1.0
    tree.links.new(dir_bw.outputs[0], dir_scale.inputs[0])

    cmb_h = tree.nodes.new("CompositorNodeCombineColor")
    tree.links.new(div_h.outputs[0],     cmb_h.inputs[0])
    tree.links.new(rl.outputs["AO"],     cmb_h.inputs[1])
    tree.links.new(dir_scale.outputs[0], cmb_h.inputs[2])

    fo_hao = tree.nodes.new("CompositorNodeOutputFile")
    fo_hao.base_path = f"{WORK}/pack"
    configure_raw_png_output(fo_hao)
    fo_hao.file_slots[0].path = f"{orient}_height_ao_"
    tree.links.new(cmb_h.outputs[0], fo_hao.inputs[0])

    scene.frame_set(1)
    print(f"[Blender] Rendu Cycles GPU {orient} ({RENDER_PX}x{RENDER_PX}, 0.25 m/px)...")
    bpy.ops.render.render(write_still=False)

    for tag in ("albedo", "normal", "height_ao"):
        src = f"{WORK}/pack/{orient}_{tag}_0001.png"
        dst = f"{WORK}/pack/{orient}_{tag}.png"
        if os.path.exists(src):
            os.replace(src, dst)

print("[Blender] Témoin HD 0,25 m/px terminé avec succès !")
'''

with open("/content/work/run_blender_multipass.py", "w") as fp:
    fp.write(blender_script)

with open("/content/work/render_cfg.json", "w") as fp:
    json.dump({
        "sector_id": SECTOR_ID,
        "sector_name": SECTOR_NAME,
        "center_e": CENTER_E,
        "center_n": CENTER_N,
        "span_m": SPAN_M,
        "capture_m": CAPTURE_M,
        "render_px": RENDER_PX,
        "orientations": ORIENTATIONS,
        "relief_scale": RELIEF_SCALE,
        "cycles_samples": CYCLES_SAMPLES,
        "bordeaux_3d_dir": BORDEAUX_3D_DIR,
    }, fp, indent=2)

res = subprocess.run([BLENDER_BIN, "-b", "--python", "/content/work/run_blender_multipass.py"])
if res.returncode != 0:
    raise RuntimeError(f"Blender s'est arrêté avec le code {res.returncode}.")

os.makedirs("/content/work/pack", exist_ok=True)
scene_metrics = json.load(open("/content/work/scene_metrics.json")) if os.path.exists("/content/work/scene_metrics.json") else {}
manifest = {
    "version": 2,
    "sectorId": SECTOR_ID,
    "sectorName": SECTOR_NAME,
    "centerE": CENTER_E,
    "centerN": CENTER_N,
    "spanM": SPAN_M,
    "renderPx": RENDER_PX,
    "maxZ": float(scene_metrics.get("max_z_scene", 38.0)),
    "bakedSunHour": 17.0,
    "bakedSunDir": [-0.683, 0.705, 0.184],
    "orientations": ORIENTATIONS,
    "source": "Blender 4.2 Cycles GPU v2 (0.125 m/px DA Master Bordeaux · 3D Facades + Botanical Trees + Astronomical Cycles Shadows)",
}
with open("/content/work/pack/manifest.json", "w") as fp:
    json.dump(manifest, fp, indent=2)

zip_path = f"/content/work/{SECTOR_ID}_multipass.zip"
with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for fn in sorted(os.listdir("/content/work/pack")):
        zf.write(f"/content/work/pack/{fn}", arcname=fn)

size_mb = os.path.getsize(zip_path) / (1024 * 1024)
print(f"\\n>>> PACK TÉMOIN HD 0,25 m/px PRÊT : {zip_path} ({size_mb:.1f} Mo)")

if SAVE_TO_DRIVE and os.path.isdir(DRIVE_OUT_DIR):
    drive_dst = os.path.join(DRIVE_OUT_DIR, f"{SECTOR_ID}_multipass.zip")
    shutil.copy2(zip_path, drive_dst)
    print(f">>> Copié sur Google Drive : {drive_dst}")

try:
    from google.colab import files
    files.download(zip_path)
except Exception:
    print("Téléchargez le fichier depuis le panneau Fichiers à gauche :", zip_path)`;

  const nb = {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: {
        display_name: 'Python 3',
        language: 'python',
        name: 'python3',
      },
      accelerator: 'GPU',
    },
    cells: [
      makeMarkdownCell([
        `# Témoin DA Master Bordeaux (${(spanM / renderPx).toFixed(3)} m/px) — Blender 4.2 Cycles GPU`,
        ``,
        `**Secteur :** ${sectorName} (${centerE} / ${centerN}) · **Cadre :** ${spanM} m en ${renderPx}×${renderPx} px (**${(spanM / renderPx).toFixed(3)} m/px** — ~80 px par maison à 0,125 m/px !)`,
        ``,
        `Détail architectural & botanique calibré sur la **DA Master · Ligne Claire Référence Bordeaux** :`,
        `- **Façades 3D véritables** : fenêtres encadrées en pierre (appuis, linteaux, croisillons blancs, vitres sombres), **volets battants 3D girondins** (bleu Bassin, vert sauge, ardoise, taupe, basque), portes d'entrée, soubassements, débords de toit +38 cm et cheminées.`,
        `- **Arbres botaniques haute finesse (165–182 touffes/arbre)** : **Pins maritimes** à long tronc rouge-brun courbé + branches charpentières visibles + 6 plateaux parasol aérés ; **Chênes/Feuillus** en 8 sous-houppiers sculptés à 3 tons.`,
        `- **Voirie vivante 3072 px** : BD ORTHO 20 cm nettoyée, cadastre fin, trottoirs, pointillés blancs, passages piétons et petits véhicules 3D sur les grands axes.`,
        `- **Vraies ombres portées ray-tracées Cycles GPU + normales RAW linéaires** (pack \`version: 2\`).`,
      ]),
      makeCodeCell(cell1Config),
      makeCodeCell(cell2Install),
      makeCodeCell(cell3FetchData),
      makeCodeCell(cell4Lod2),
      makeCodeCell(cell5Blender),
    ],
  };

  return JSON.stringify(nb, null, 2);
}
