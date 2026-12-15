import type { CityPack } from './CityPack';

/**
 * `extends` merging: how a pack that says `"extends": "winnipeg"` builds on
 * Winnipeg without copying (and later merge-conflicting) its files.
 *
 * - **Lists are appended**, base entries first: landmarks, props, set pieces,
 *   shop chains and placed neon signs. A remix adds to the city; to change
 *   something the base places, fork the base pack instead.
 * - **Scalars are overridden** by the child: identity (slug, name, region),
 *   spawn, the neon `auto` word, and each `sky` field.
 * - **The map is inherited** unless the child names its own (`map`); the
 *   loader (loadCity.ts) decides which folder it comes from.
 *
 * One level only: the base's own `extends` is ignored (the loader reports it).
 */

/**
 * Merges a child pack over its base.
 *
 * @param base - The pack named by `child.extends` (validated).
 * @param child - The pack that extends it (validated).
 * @returns One pack with the base's content plus the child's.
 */
export function mergeCityPacks(base: CityPack, child: CityPack): CityPack {
  const merged: CityPack = {
    schemaVersion: child.schemaVersion,
    slug: child.slug,
    name: child.name,
    region: child.region,
  };
  if (child.extends !== undefined) merged.extends = child.extends;
  if (child.map !== undefined) merged.map = child.map;
  const spawn = child.spawn ?? base.spawn;
  if (spawn) merged.spawn = spawn;
  if (base.sky || child.sky) merged.sky = { ...base.sky, ...child.sky };

  const landmarks = append(base.landmarks, child.landmarks);
  if (landmarks) merged.landmarks = landmarks;
  const props = append(base.props, child.props);
  if (props) merged.props = props;
  const setPieces = append(base.setPieces, child.setPieces);
  if (setPieces) merged.setPieces = setPieces;
  const shopChains = append(base.shopChains, child.shopChains);
  if (shopChains) merged.shopChains = shopChains;
  if (base.neonSigns || child.neonSigns) {
    const auto = child.neonSigns?.auto ?? base.neonSigns?.auto;
    const placed = [...(base.neonSigns?.placed ?? []), ...(child.neonSigns?.placed ?? [])];
    merged.neonSigns = {};
    if (auto) merged.neonSigns.auto = auto;
    if (placed.length > 0) merged.neonSigns.placed = placed;
  }
  return merged;
}

/** Base entries then child entries, or undefined when neither pack has the list. */
function append<T>(base: readonly T[] | undefined, child: readonly T[] | undefined): T[] | undefined {
  return base || child ? [...(base ?? []), ...(child ?? [])] : undefined;
}
