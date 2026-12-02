'use client';

import { useEffect, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useOnline, useQueueSize } from '@/hooks/use-offline';
import { describeQueue } from '@/lib/capture-queue';
import styles from './offline-mode.module.css';

// Offline mode for the installed board: registers public/sw.js (production
// only — see the note there) and shows the status pill while offline and
// while a quick capture is waiting to save. The queue itself is flushed by
// the board (useCaptureQueueFlush), which owns the save and the refresh.
//
// It is also the other half of opening from the kept copy. The worker
// answers a navigation with the page as it was last rendered, so the board
// is on screen at once; `renderedAt` is the server's clock when this
// document was rendered (layout.tsx), and a document older than
// STALE_AFTER_MS came from that cache, so it gets a router.refresh. The
// board copies its fresh props into state, so the cards catch up in place.
// Offline the refresh fails quietly and the copy stands.
//
// basePath is /kanban and is not applied to runtime strings, so the worker's
// URL and scope are spelled out, as MasterNav's hrefs are in layout.tsx.
// The scope is /kanban because that, with no trailing slash, is the board's
// URL; it needs the Service-Worker-Allowed header (next.config.ts). If that
// header ever goes missing the registration is refused, and the old
// /kanban/ scope is the fallback: offline for sub-pages, as before.
const SW_URL = '/kanban/sw.js';
const SW_SCOPE = '/kanban';
const SW_OLD_SCOPE = '/kanban/';

// Half a minute, not seconds: a phone whose clock drifts from the server's
// should not refresh every open. A false positive costs one server render.
const STALE_AFTER_MS = 30_000;

export function OfflineMode({ renderedAt }: { renderedAt: number }) {
  const online = useOnline();
  const queued = useQueueSize();
  const router = useRouter();
  const [catchingUp, startTransition] = useTransition();

  useEffect(() => {
    if (Date.now() - renderedAt < STALE_AFTER_MS) return;
    startTransition(() => router.refresh());
  }, [renderedAt, router, startTransition]);

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const sw = navigator.serviceWorker;
    if (process.env.NODE_ENV !== 'production') {
      // A worker from a production visit to this origin would serve stale
      // chunks against the dev server; make sure none is left.
      sw.getRegistrations().then((regs) => regs.forEach((r) => r.unregister())).catch(() => {});
      return;
    }
    sw.register(SW_URL, { scope: SW_SCOPE })
      .then(async () => {
        // The registration this replaces. Left in place it would keep
        // answering for everything under /kanban/ (the longer scope wins).
        const old = new URL(SW_OLD_SCOPE, window.location.origin).href;
        for (const reg of await sw.getRegistrations()) {
          if (reg.scope === old) await reg.unregister();
        }
      })
      .catch(() => sw.register(SW_URL, { scope: SW_OLD_SCOPE }))
      .catch((e) => console.warn('[offline] service worker registration failed:', e));
  }, []);

  const text = !online
    ? `Offline — showing the board as last seen. Changes won't save. ${describeQueue(queued, false)}`.trim()
    : describeQueue(queued, true) || (catchingUp ? 'Catching up.' : '');
  if (!text) return null;

  return (
    <div role="status" aria-live="polite" className={styles.Pill}>
      <span aria-hidden className={styles.Dot} data-online={online ? '' : undefined} />
      {text}
    </div>
  );
}
