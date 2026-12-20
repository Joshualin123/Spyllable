"use client";

import { useEffect, useState, type ReactNode } from "react";
import { HEALTH_URL } from "../lib/api";

const POLL_INTERVAL_MS = 3000;
const ATTEMPT_TIMEOUT_MS = 10000;
const SLOW_NOTICE_MS = 45000;

type BackendGateProps = {
  children: ReactNode;
};

export default function BackendGate({ children }: BackendGateProps) {
  const [ready, setReady] = useState(false);
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    if (ready) return;

    let cancelled = false;
    let controller: AbortController | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    // The backend sleeps on free hosting, so tell the user when the wait is long.
    const slowTimer = setTimeout(() => {
      if (!cancelled) setSlow(true);
    }, SLOW_NOTICE_MS);

    async function check(): Promise<void> {
      controller = new AbortController();
      const attemptTimer = setTimeout(() => controller?.abort(), ATTEMPT_TIMEOUT_MS);
      let ok = false;
      try {
        const response = await fetch(HEALTH_URL, {
          cache: "no-store",
          signal: controller.signal,
        });
        ok = response.status === 200;
      } catch {
        // Network error, timeout or aborted request: try again later.
        ok = false;
      } finally {
        clearTimeout(attemptTimer);
      }

      if (cancelled) return;

      if (ok) {
        clearTimeout(slowTimer);
        setReady(true);
        return;
      }

      // Schedule the next check only after this one finished, so requests never overlap.
      retryTimer = setTimeout(() => {
        void check();
      }, POLL_INTERVAL_MS);
    }

    void check();

    return () => {
      cancelled = true;
      clearTimeout(slowTimer);
      clearTimeout(retryTimer);
      controller?.abort();
    };
  }, [ready]);

  if (ready) return <>{children}</>;

  return (
    <main className="backend-gate" role="status" aria-live="polite" aria-busy="true">
      <div className="backend-gate-card">
        <h1 className="home-title backend-gate-title">
          Spell
          <span className="logo-dot">·</span>a<span className="logo-dot">·</span>bl
        </h1>
        <span className="backend-gate-spinner" aria-hidden="true" />
        <p className="backend-gate-status">Waking up the server…</p>
        <p className="backend-gate-detail">
          This site uses free hosting. It can take up to a minute to start.
        </p>
        {slow ? (
          <p className="backend-gate-slow">
            The server is taking longer than usual. This is often because free hosting puts the
            server to sleep when no one is playing. Disclaimer: this site uses free hosting. It
            can have a delay of up to 50 seconds after the site has been inactive. Please keep
            this page open.
          </p>
        ) : null}
      </div>
    </main>
  );
}
