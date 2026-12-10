/**
 * QA tooling switch. Test hooks and per-frame diagnostics are on in dev and,
 * in a production build, only with `?qa` in the URL (the canvas inspector
 * and bot playtests add it) — players never pay for them.
 */
export const QA_ENABLED: boolean =
  import.meta.env.DEV || new URLSearchParams(window.location.search).has('qa');
