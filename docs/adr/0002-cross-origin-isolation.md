# ADR-0002 — Site-wide cross-origin isolation

- Status: **Accepted** 2026-12-10 (decision D3 in `docs/refactor/02-PLAN.md`)
- Related: ADR-0001 (engine topology)

## Context

`SharedArrayBuffer` — needed for the lock-free telemetry, capture and (if ADR-0001's gate says
so) command rings — only exists in a cross-origin-isolated document: `Cross-Origin-Opener-Policy:
same-origin` plus `Cross-Origin-Embedder-Policy: require-corp` or `credentialless`.

The site is one React Router SPA (`/`, `/projects/:id`, `/studio`, `/events`, `/worship`, …).
Isolation is decided per document at load time, so isolating only `/studio` would mean making it a
separate HTML entry reached by hard navigation.

## Decision

Isolate the **whole site**. One document, one routing model, SAB available everywhere.

## Consequences

- **Safari has no `credentialless`** (Chrome and Firefox do), so the policy is `require-corp`
  everywhere. Every cross-origin subresource must answer with CORS (`crossorigin="anonymous"`)
  or `Cross-Origin-Resource-Policy: cross-origin`.
- **YouTube iframes won't load inline** under `require-corp`. `YoutubeFacade` changes to open the
  video in a new tab (keep the thumbnail facade, which already avoids loading the player).
  YouTube thumbnail images also need checking for CORS/CORP.
- **Sanity**: images (`cdn.sanity.io`) and API fetches need CORS verified; add
  `crossorigin="anonymous"` to `<img>` tags built by `sanity/image.ts`.
- **COOP same-origin** severs `window.opener` for cross-origin popups (OAuth flows, payment
  popups). None exist today; any future one needs a design review.
- Dev parity: Vite `server.headers` and `preview.headers` send the same two headers, so isolation
  bugs show up locally rather than first in production.
- Rollout: ship `Cross-Origin-Embedder-Policy-Report-Only` first, fix everything it reports,
  then enforce.
- Fallback stays: every SAB path keeps a `postMessage` fallback keyed on `crossOriginIsolated`,
  so a misconfigured deploy degrades instead of breaking audio.
