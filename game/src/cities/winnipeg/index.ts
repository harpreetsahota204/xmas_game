import { registerCodeLandmarks } from '../../city/ModelRegistry';
import { WINNIPEG_LANDMARKS } from '../../world/Landmarks';

/**
 * Winnipeg's code-built landmarks, registered as `winnipeg/<id>` so any
 * city pack can place them (the ids and names are listed in
 * docs/CITY_PACKS.md). The builders live with the landmark kit in
 * world/Landmarks.ts; this module is the registration a Tier 3 city copies.
 */
registerCodeLandmarks('winnipeg', WINNIPEG_LANDMARKS);
