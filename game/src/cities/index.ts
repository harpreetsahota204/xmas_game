/**
 * Loads every city's code (Tier 3 landmarks) so its registrations run:
 * each `game/src/cities/<slug>/index.ts` calls `registerCodeLandmarks`
 * (city/ModelRegistry.ts) when imported. A new city folder is picked up
 * with no edit here; packs then place its models as `<slug>/<id>`.
 */
import.meta.glob('./*/index.ts', { eager: true });
