import { readFileSync } from 'node:fs';
import type { GameMap } from '../world/MapData';
import type { CityPack } from './CityPack';
import { layoutCity, type CityLayout } from './CityLayout';
import { mergeCityPacks } from './mergeCityPacks';
import { validateCityPack } from './validateCityPack';

/**
 * Unit-test access to the shipped city packs, read from
 * `public/cities/<slug>/` on disk the way loadCity.ts fetches them
 * (validated, `extends` merged, the map inherited). Tests that check facts
 * about a real city load its pack explicitly through here, so they keep
 * testing *that* city even after a fork changes the default.
 *
 * Node only (reads the file system); never imported by the game.
 */

/** A pack as the game would see it, plus its layout. */
export interface PackOnDisk {
  pack: CityPack;
  /** The map as the game plays it: the layout's, with the pack's spawn in its meta. */
  map: GameMap;
  layout: CityLayout;
}

const CITIES = new URL('../../public/cities/', import.meta.url);

/** Parses `public/cities/<path>`. */
function readCityFile(path: string): unknown {
  return JSON.parse(readFileSync(new URL(path, CITIES), 'utf8'));
}

/**
 * Loads a shipped pack from disk.
 *
 * @param slug - The pack folder, e.g. `winnipeg`.
 * @returns The merged pack, its map and its layout.
 * @throws Error listing the problems when the pack is invalid.
 */
export function loadPackFromDisk(slug: string): PackOnDisk {
  const validate = (folder: string): CityPack => {
    const check = validateCityPack(readCityFile(`${folder}/city.json`));
    if (!check.pack || check.problems.length > 0) throw new Error(`${folder}/city.json: ${check.problems.join('; ')}`);
    return check.pack;
  };
  const own = validate(slug);
  const base = own.extends ? validate(own.extends) : null;
  const pack = base ? mergeCityPacks(base, own) : own;
  const mapFolder = base && !own.map ? base.slug : slug;
  const layout = layoutCity(pack, readCityFile(`${mapFolder}/${own.map ?? base?.map ?? 'map.json'}`) as GameMap);
  return { pack, map: layout.map, layout };
}
