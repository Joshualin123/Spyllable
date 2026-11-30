"use client";
import { useEffect, useState } from "react";
import { Rubik_Spray_Paint } from "next/font/google";
import { useRouter } from "next/navigation";
import { GameRules } from "./components/GameRules";
import { LoadingIndicator } from "./components/LoadingScreen";
import styles from "./game/game.module.css";

const rubikSprayPaint = Rubik_Spray_Paint({
  subsets: ["latin"],
  weight: "400",
});

export default function Home() {

  const [showRules, setShowRules] = useState(true);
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
      <main className='home' aria-busy={leaving}>
        <div className='home-mid-container'>
          <h1 className={`home-title ${rubikSprayPaint.className}`}>
            Sy
            <span className="logo-dot">·</span>
            lla
            <span className="logo-dot">·</span>
            bl
            <span className="logo-dot">.</span>
            io
          </h1>
          <div className='home-mid-bottom-container'>
            <button className='home-start-button' onClick={play} disabled={leaving}>
              Play
            </button>
            <button
              className='home-rules-button'
              onClick={() => setShowRules((open) => !open)}
              aria-expanded={showRules}
              disabled={leaving}
            >
              {showRules ? "Hide rules" : "Show rules"}
            </button>
          </div>
          {showRules && <GameRules />}
        </div>
        {leaving && (
          <div className={styles.loadingOverlay}>
            <LoadingIndicator label="Opening game settings…" detail="This can take a moment the first time" />
          </div>
        )}
      </main>
  );
}
