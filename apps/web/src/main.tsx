import React from "react";
import ReactDOM from "react-dom/client";
import posthog from "posthog-js";
import { PostHogProvider } from "posthog-js/react";
import App from "./App";
import "./index.css";
import {
  cleanupStaleServiceWorkers,
  registerServiceWorker,
} from "./services/service-worker";
import { auth } from "./config/firebase-config";
import { isAuthedMediaUrl, hasTokenParam } from "./services/authed-media";
import { installStorageFullWatch, setBlockTokenProvider } from "@openreel/asset-browser";
import { startSceneSlotHealer } from "./services/scene-slot-healer";
import { startSpeedSync } from "./services/speed-sync";
import { startTimelineLength } from "./services/timeline-length";
import { startPins } from "./services/pins";

// Scene slots saved before 24 Dec 2026 at a guessed 6 s: repaired from the
// footage's real length on every load. See services/scene-slot-heal.ts.
startSceneSlotHealer();
startSpeedSync();
startTimelineLength();
// What is pinned to something in footage stays on it when the footage is edited.
startPins();

/**
 * A PRESS INSIDE THE EDITOR GIVES IT THE KEYBOARD.
 *
 * The editor runs in an iframe. Handles that cancel mousedown so a drag does
 * not select text (the cut / roll seam, fades, volume points, ...) also stop
 * the browser moving focus into the frame, so when such a drag was the
 * first thing done after opening the editor, Ctrl+Z, Space and every other
 * shortcut went to the page around it (24 Dec 2026).
 */
window.addEventListener(
  "pointerdown",
  () => {
    if (!document.hasFocus()) window.focus();
  },
  true,
);

/**
 * Tell the shared block preview how THIS app gets a token.
 *
 * The block library is read over an authenticated route, and the renderer that
 * paints a live preview lives in `@openreel/asset-browser` — shared with the
 * board, which has no Firebase of its own and asks its parent instead. The one
 * thing it cannot know is where the credentials are, so each app answers here.
 * Set at module scope, before React mounts, so the first tile to become visible
 * already has one.
 */
setBlockTokenProvider(async () => {
  try {
    const u = auth.currentUser;
    return u ? await u.getIdToken(false) : null;
  } catch {
    return null;
  }
});

// Auth-stamp every same-origin fetch of an authenticated media path —
// `/api/studio/local-asset` AND the media-library file/thumb/proxy routes.
// The list lives in services/authed-media.ts and is shared with the loader:
// this hook used to know only local-asset, so a Library item dragged onto
// the timeline fetched `/api/media-library/file` bare, got 401, and the drop
// silently did nothing (9 Oct 2026). These endpoints require a Firebase ID
// token (via Authorization: Bearer … header, OR ?t=<idToken> query
// fallback), but multiple consumers
// downstream — playback-controller's HTMLAudioElement fallback,
// export-engine's audio prefetch, voidspace-loader's blob fetcher —
// hit the URL with a plain `fetch()`. Without auth, they all 401, the
// blob comes back null, and the audio engine silently drops the track.
// Symptom users see: music_url is in Firestore, "Background Music"
// shows on the timeline with a 5-minute clip, but no sound plays in
// preview AND the exported MP4 has video-only audio (narration only).
//
// Patch is keyed on the URL path, not the consumer, so any future
// fetch added in any package is auto-authed too. Cross-origin URLs
// (Suno temp links, Kie outputs, Firebase Storage gs://…) keep their
// existing query strings untouched.
if (typeof window !== "undefined") {
  const origFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    if (rawUrl && isAuthedMediaUrl(rawUrl) && !hasTokenParam(rawUrl)) {
      try {
        const u = auth.currentUser;
        const token = u ? await u.getIdToken(false) : "";
        if (token) {
          const sep = rawUrl.includes("?") ? "&" : "?";
          const stamped = `${rawUrl}${sep}t=${encodeURIComponent(token)}`;
          if (typeof input === "string" || input instanceof URL) {
            return origFetch(stamped, init);
          }
          // Request object — preserve its method/headers/body but
          // swap the URL. Request.clone() doesn't change the URL, so
          // we rebuild via the constructor with `input` as init source.
          return origFetch(new Request(stamped, input as Request), init);
        }
      } catch {
        // Fall through to unauthenticated fetch — surface 401 to caller.
      }
    }
    return origFetch(input, init);
  };
}

// After the auth stamp above, so the watcher wraps it: storage full → host sheet.
installStorageFullWatch();

const POSTHOG_KEY = import.meta.env.VITE_PUBLIC_POSTHOG_KEY;
const POSTHOG_HOST = import.meta.env.VITE_PUBLIC_POSTHOG_HOST;

if (POSTHOG_KEY && POSTHOG_HOST) {
  posthog.init(POSTHOG_KEY, {
    api_host: POSTHOG_HOST,
    capture_pageview: true,
    capture_pageleave: true,
  });
}

void cleanupStaleServiceWorkers();
registerServiceWorker().then((registration) => {
  if (registration) {
  }
});

// Synchronous fail-fast cleanup of any stale Service Worker that was
// installed by an earlier standalone openreel build (origin localhost:5173).
// When this iframe loads in the embedded chat, that SW will intercept
// asset and API requests and serve cached responses pointing at a port
// that's no longer running — the user sees "localhost refused to
// connect" inside the iframe on first load. registerServiceWorker()
// also unregisters but its async cleanup runs after the lazy imports
// below have already gone through the SW. We fire an additional
// fire-and-forget cleanup HERE so the unregister starts before the
// React tree even begins importing chunks.
if (typeof window !== "undefined" && typeof navigator !== "undefined") {
  const isEmbedded =
    window.self !== window.top ||
    new URLSearchParams(window.location.search).get("embed") === "1";
  if (isEmbedded) {
    void (async () => {
      try {
        const regs = await navigator.serviceWorker?.getRegistrations?.();
        for (const r of regs ?? []) {
          try { await r.unregister(); } catch { /* ignore */ }
        }
        if (typeof caches !== "undefined" && caches.keys) {
          const keys = await caches.keys();
          for (const k of keys) {
            try { await caches.delete(k); } catch { /* ignore */ }
          }
        }
      } catch { /* best-effort */ }
    })();
  }
}

// DEV/TEST-ONLY: expose the Zustand stores on window so headless tests
// (Playwright) can seed a project + clips and exercise timeline interactions
// like marquee selection that depend on REAL layout (getBoundingClientRect) —
// something jsdom cannot provide. Guarded by import.meta.env.DEV, so it is
// tree-shaken out of the production /studio/ bundle entirely.
if (import.meta.env.DEV && typeof window !== "undefined") {
  void Promise.all([
    import("./stores/project-store"),
    import("./stores/ui-store"),
    import("./stores/timeline-store"),
  ]).then(([proj, ui, timeline]) => {
    (window as unknown as { __test?: unknown }).__test = {
      project: proj.useProjectStore,
      ui: ui.useUIStore,
      timeline: timeline.useTimelineStore,
    };
  });
}

const root = document.getElementById("root")!;

ReactDOM.createRoot(root).render(
  <React.StrictMode>
    {POSTHOG_KEY && POSTHOG_HOST ? (
      <PostHogProvider client={posthog}>
        <App />
      </PostHogProvider>
    ) : (
      <App />
    )}
  </React.StrictMode>,
);
