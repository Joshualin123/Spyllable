"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import styles from "../game/game.module.css";
import { LoadingIndicator } from "./LoadingScreen";

export default function PlayButton() {
  const [leaving, setLeaving] = useState(false);
  const router = useRouter();

  // The settings route is compiled on first visit. Start that before Play is pressed,
  // and cover the wait immediately so the click never looks frozen.
  useEffect(() => {
    router.prefetch("/game");
  }, [router]);

  function play() {
    setLeaving(true);
    router.push("/game");
  }

  return (
    <>
      <button className="home-start-button" onClick={play} disabled={leaving}>
        Play
      </button>
      {leaving && (
        <div className={styles.loadingOverlay} aria-busy="true">
          <LoadingIndicator
            label="Opening game settings…"
            detail="This can take a moment the first time"
          />
        </div>
      )}
    </>
  );
}
