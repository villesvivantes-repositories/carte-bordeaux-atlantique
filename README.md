# Carte Isométrique — Bordeaux Atlantique & Gironde

Explorateur cartographique isométrique et 3D temps réel du territoire **Bordeaux – Bassin d'Arcachon – Estuaire de la Gironde – Côte Atlantique**, rendu en style **ligne claire** (WebGL / Three.js) avec ombres solaires astronomiques, marées dynamiques, nuages volumétriques, bloc-diagramme topographique/bathymétrique et scénario territorial **Post-incendie 2026**.

Conception et réalisation : **[Villes Vivantes](https://villesvivantes.com/)** · Licence : **[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/deed.fr)**

---

## Emprise géographique & référentiels

- **Emprise couverte** : rectangle de **81,92 km × 98,30 km** en Gironde (de Sanguinet / Cazaux au sud jusqu'à Hourtin / Pauillac / Blaye au nord, et de l'océan Atlantique à l'ouest jusqu'à l'est de Bordeaux / Garonne / Dordogne).
- **Système de coordonnées planimétrique** : **RGF93 v1 / Lambert-93 (`EPSG:2154`)** — `E ∈ [352 256 ; 434 176]`, `N ∈ [6 381 568 ; 6 479 872]`.
- **Pyramide multi-résolution** : 3 niveaux emboîtés alignés au sous-pixel :
  - **LOD 0** : tuiles de `16 384 m` (vue d'ensemble Gironde)
  - **LOD 1** : tuiles de `4 096 m` (échelle régionale / métropole / bassin)
  - **LOD 2** : tuiles de `512 m` (échelle quartier / bâti détaillé & 3D libre)
- **Référentiels altimétriques** :
  - **Terre ferme** : **NGF-IGN69** (mètres).
  - **Domaine maritime & estran** : **Zéro Hydrographique / PBMA** (Plus Basses Mers Astronomiques), raccordé au NGF-IGN69 par la constante officielle SHOM RAM à Arcachon-Eyrac (`Z_ZH = Z_IGN69 + 1,98 m`).

---

## Sources de données ouvertes (inventaire exhaustif)

L'application repose exclusivement sur des données publiques et ouvertes, combinées lors de la génération des tuiles (en temps réel via le serveur Node.js local ou pré-calculées sur CDN pour l'hébergement statique GitHub Pages).

### 1. Relief, altimétrie & canopée — IGN (Géoplateforme)

| Donnée | Service & couche exacte (`data.geopf.fr`) | Usage dans la carte | Licence |
| :--- | :--- | :--- | :--- |
| **LiDAR HD — MNS** (Modèle Numérique de Surface) | WMS-R `IGNF_LIDAR-HD_MNS_ELEVATION.ELEVATIONGRIDCOVERAGE.LAMB93` | Hauteur réelle des bâtiments, de la canopée forestière, des haies et micro-reliefs (`MNS - MNT`) | Licence Ouverte 2.0 (Etalab) |
| **MNS Haute Résolution** *(secours)* | WMS-R `ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES.MNS` | Complément automatique hors couverture LiDAR HD | Licence Ouverte 2.0 (Etalab) |
| **LiDAR HD — MNT** (Modèle Numérique de Terrain) | WMS-R `IGNF_LIDAR-HD_MNT_ELEVATION.ELEVATIONGRIDCOVERAGE.LAMB93` | Topographie nue du sol, dunes, coteaux, estran intertidal (0,5 m) et coupe du bloc-diagramme | Licence Ouverte 2.0 (Etalab) |
| **RGE ALTI®** *(secours)* | WMS-R `ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES` | Complément altimétrique continu hors dalles LiDAR HD | Licence Ouverte 2.0 (Etalab) |

### 2. Imagerie aérienne & fonds cartographiques — IGN (Géoplateforme)

| Donnée | Service & couche exacte (`data.geopf.fr`) | Usage dans la carte | Licence |
| :--- | :--- | :--- | :--- |
| **BD ORTHO®** | WMS-R `ORTHOIMAGERY.ORTHOPHOTOS` | Teintes naturelles de référence (toitures, vignobles, sable dunaire, forêts, eau) et détection d'estran/écume | Licence Ouverte 2.0 (Etalab) |
| **Plan IGN v2** | WMS-R `GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2` & WMTS (sélecteur d'emprise) | Repérage cartographique et sélection d'emprise | Licence Ouverte 2.0 (Etalab) |

### 3. Topographie vectorielle & occupation du sol — IGN (Géoplateforme)

| Donnée | Service & couche exacte (`data.geopf.fr/wfs/ows`) | Usage dans la carte | Licence |
| :--- | :--- | :--- | :--- |
| **BD TOPO® v3 — Bâtiments** | WFS `BDTOPO_V3:batiment` | Emprises, hauteurs, natures et typologies architecturales des bâtiments (isométrique & 3D) | Licence Ouverte 2.0 (Etalab) |
| **BD TOPO® v3 — Surfaces hydrographiques** | WFS `BDTOPO_V3:surface_hydrographique` | Emprise exacte de la Garonne, de la Dordogne, de l'Estuaire, des lacs landais (Cazaux, Lacanau, Hourtin) et du Bassin d'Arcachon (carte + coupe du bloc-diagramme) | Licence Ouverte 2.0 (Etalab) |
| **BD TOPO® v3 — Tronçons hydrographiques** | WFS `BDTOPO_V3:troncon_hydrographique` | Rivières étroites, esteys, crastes et cours d'eau secondaires | Licence Ouverte 2.0 (Etalab) |
| **BD TOPO® v3 — Réseau routier** | WFS `BDTOPO_V3:troncon_de_route` et `BDTOPO_V3:route_numerotee_ou_nommee` | Routes, autoroutes, pistes forestières et voiries urbaines hiérarchisées | Licence Ouverte 2.0 (Etalab) |
| **BD TOPO® v3 — Constructions linéaires** | WFS `BDTOPO_V3:construction_lineaire` | Ponts, jetées, digues, quais et ouvrages d'art | Licence Ouverte 2.0 (Etalab) |
| **BD TOPO® v3 — Terrains de sport** | WFS `BDTOPO_V3:terrain_de_sport` | Stades et équipements sportifs de plein air | Licence Ouverte 2.0 (Etalab) |
| **BD Forêt® v2** | WFS `LANDCOVER.FORESTINVENTORY.V2:formation_vegetale` | Distinction précise des peuplements (pin maritime landais, chênes, feuillus, landes) | Licence Ouverte 2.0 (Etalab) |
| **CORINE Land Cover 2018 France** | WFS `LANDCOVER.CLC18_FR:clc18_fr` | Classification macro de l'occupation du sol (vignobles, zones humides, urbain, agriculture) aux échelles LOD 0 / LOD 1 | Licence Ouverte 2.0 (Etalab) / Copernicus |

### 4. Bathymétrie côtière & marées — SHOM & IGN

| Donnée | Service & couche exacte (`services.data.shom.fr`) | Usage dans la carte | Licence |
| :--- | :--- | :--- | :--- |
| **MNT Côtier HOMONIM — Bassin d'Arcachon (20 m)** | WMS-R `MNT_COTIER_ARCACHON_HOMONIM_20m_PBMA_3857_WMSR` | Bathymétrie continue des chenaux immergés, bancs de sable (Banc d'Arguin, passes) et plateau côtier jusqu'à −25 m PBMA | Licence Ouverte 2.0 (SHOM) |
| **Litto3D® Nouvelle-Aquitaine 2020–2022** | WMS-R `LITTO3D_NAQ_2020_2022_PYR_3857_WMSR` | Frange topo-bathymétrique haute résolution, petits chenaux d'estran (*esteys*) et raccord terre-mer (co-produit SHOM / IGN) | Licence Ouverte 2.0 (SHOM / IGN) |
| **Prédictions de marée officielles SHOM** | `services.data.shom.fr/hdm/vignette/grande/ARCACHON_EYRAC` | Hauteur d'eau en temps réel (en m ZH), pleines/basses mers et coefficients de marée à Arcachon (Eyrac), complétés par un modèle astronomique harmonique pour le curseur horaire/saisonnier | Données publiques SHOM |

### 5. Littoral & ostréiculture — DDTM 33 / Ministère de la Transition écologique

| Donnée | Service & couche exacte | Usage dans la carte | Licence |
| :--- | :--- | :--- | :--- |
| **Cadastre ostréicole de la Gironde** | WFS Géo-IDE `ms:l_cadastre_ostreicole_mer_d33` (`ogc.geo-ide.developpement-durable.gouv.fr/wxs`) | Localisation des parcs à huîtres du Bassin d'Arcachon et affinage de la zone intertidale | Licence Ouverte 2.0 (Etalab) |

### 6. Incendies de forêt 2026 — Copernicus EMS / EFFIS (Commission européenne)

| Donnée | Source & fichier embarqué | Usage dans la carte | Licence |
| :--- | :--- | :--- | :--- |
| **Périmètres des surfaces brûlées 2026 (EFFIS)** | Couche officielle Copernicus EFFIS `ms:modis.ba.poly` (source amont identique à la carte IGN *Incendies 2026*), pré-extraite en Lambert-93 dans `public/data/effis-2026-gironde.json` (17 feux en Gironde, 37 523 ha dont le feu du Porge : 37 191 ha) | Scénario territorial **« Post-incendie 2026 »** : masquage cartographique exact des zones brûlées tout en préservant la lisibilité du relief | Licence libre Copernicus (UE) |

### 7. Enrichissement bâti, géocodage & compléments

| Producteur | Service / API | Usage dans la carte | Licence |
| :--- | :--- | :--- | :--- |
| **CSTB — BDNB** (Base de Données Nationale des Bâtiments) | `api.bdnb.io/v1/bdnb/donnees/batiment_groupe_complet/bbox` | Matériaux de façades et toitures, années de construction et validation de hauteurs sur le bâti détaillé (LOD 2) | Licence Ouverte 2.0 (Etalab) |
| **OpenStreetMap** | `api.openstreetmap.org/api/0.6/map.json` & Overpass API (`overpass-api.de`) | Enrichissement des tags architecturaux (formes/matériaux de toitures, hauteurs, aménagements urbains) | ODbL 1.0 (© Contributeurs OpenStreetMap) |
| **Bordeaux Métropole Open Data** *(optionnel)* | WFS `data.bordeaux-metropole.fr/wfs` — `bm:to_eqbat_s` (nécessite `BORDEAUX_METROPOLE_WFS_KEY`) | Qualification complémentaire des équipements publics et bâtiments patrimoniaux métropolitains | Licence Ouverte 2.0 (Bordeaux Métropole) |
| **IGN / DINUM — Base Adresse Nationale (BAN)** | `data.geopf.fr/geocodage/search/` & `api-adresse.data.gouv.fr/search/` | Barre de recherche d'adresses réelles, rues, lieux et communes en Gironde | Licence Ouverte 2.0 (Etalab) |
| **Panoramax** *(studio interne uniquement)* | `api.panoramax.xyz/api/search` | Repérage photographique au niveau de la rue dans les outils studio | Licences libres / CC-BY-SA |

---

## Architecture & déploiement

### Mode local (développement avec proxy de données en direct)

```bash
npm install
npm run dev
```

Le serveur Express (`server.ts`, port `3000`) sert l'interface React/Vite et fait office de proxy avec mise en cache disque locale (`.tile-cache/`) vers les services IGN, SHOM, BDNB, OSM et Géo-IDE.

### Pré-calcul des tuiles vers Bunny.net CDN

Pour un déploiement 100 % statique sans serveur backend (GitHub Pages), les tuiles pré-assemblées (MNS/MNT, ortho, bathymétrie SHOM, vecteurs) peuvent être générées et téléversées sur une Storage Zone Bunny.net :

```bash
npm run export:bunny -- --upload
```

Variables nécessaires (voir `.env.example`) : `BUNNY_STORAGE_ZONE`, `BUNNY_ACCESS_KEY`, `BUNNY_STORAGE_HOST`. Un workflow dédié est également disponible dans `.github/workflows/export-bunny-tiles.yml`.

### Publication sur GitHub Pages

Le workflow `.github/workflows/deploy-pages.yml` compile automatiquement l'explorateur statique (`VITE_BASE_PATH` + `VITE_TILE_CDN_BASE`) et le publie sur **GitHub Pages** à chaque push sur `main` ou `master` (après activation de **Settings → Pages → Source : GitHub Actions**).

---

## Attributions & licences des données

- **IGN** : Données issues de la Géoplateforme IGN (LiDAR HD, RGE ALTI®, BD ORTHO®, BD TOPO® v3, BD Forêt® v2, Plan IGN v2) — *Licence Ouverte / Open Licence v2.0 (Etalab)*.
- **SHOM** : Données bathymétriques HOMONIM, Litto3D® (co-produit SHOM/IGN) et prédictions de marée — *© SHOM, Licence Ouverte v2.0*.
- **Copernicus / EFFIS** : Contient des informations modifiées du service Copernicus Emergency Management Service (EFFIS 2026) — *Commission européenne*.
- **CSTB** : Base de Données Nationale des Bâtiments (BDNB) — *Licence Ouverte v2.0*.
- **DDTM 33 / Géo-IDE** : Cadastre ostréicole de la Gironde — *Licence Ouverte v2.0*.
- **OpenStreetMap** : *© Les contributeurs d'OpenStreetMap (ODbL)*.
- **BAN** : Base Adresse Nationale — *Licence Ouverte v2.0*.

---

## Crédits & Licence

- **Crédit** : **[Villes Vivantes](https://villesvivantes.com/)**
- **Licence** : Ce projet et ses rendus cartographiques sont mis à disposition selon les termes de la licence **[Creative Commons Attribution - Partage dans les Mêmes Conditions 4.0 International (CC BY-SA 4.0)](https://creativecommons.org/licenses/by-sa/4.0/deed.fr)**, sous réserve des licences respectives des données sources publiques listées ci-dessus.
