"use client";

import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import styles from "../game/game.module.css";
import { LoadingIndicator } from "./LoadingScreen";
import {
  ApiError,
  createMultiRoom,
  createSingleGame,
  joinMultiRoom,
  loadRoomCredentials,
  saveRoomCredentials,
  type MultiMode,
} from "../lib/api";

type BusyAction = "solo" | "create" | "join" | null;

const busyLabels: Record<Exclude<BusyAction, null>, string> = {
  solo: "Creating your solo game…",
  create: "Creating your room…",
  join: "Joining room…",
};

function messageFrom(error: unknown, fallback: string): string {
  if (error instanceof ApiError || error instanceof Error) return error.message;
  return fallback;
}

function multiplier(value: number): string {
  return `${Math.round(value * 100) / 100}×`;
}

export default function Settings() {
  const router = useRouter();

  // Game settings. Multipliers stay visible for familiarity; scoring is points/min.
  const [wordSeconds, setWordSeconds] = useState(5);
  const [gameSeconds, setGameSeconds] = useState(60);
  const [highlightLast, setHighlightLast] = useState(true);
  const [showReset, setShowReset] = useState(true);
  const [reuseWords, setReuseWords] = useState(true);
  const [multiMode, setMultiMode] = useState<MultiMode>("vs");
  const [lives, setLives] = useState(3);

  // Multiplayer details, revealed inline when requested.
  const [roomName, setRoomName] = useState("");
  const [joinCode, setJoinCode] = useState("");
  const [joinName, setJoinName] = useState("");
  const [showCreateFields, setShowCreateFields] = useState(false);
  const [showJoinFields, setShowJoinFields] = useState(false);

  const [busy, setBusy] = useState<BusyAction>(null);
  const [error, setError] = useState("");
  const navigatedAway = useRef(false);

  // Next.js preserves this page's state when it is hidden by navigation. Clear
  // the transient button state so returning here never leaves everything disabled.
  useLayoutEffect(() => {
    return () => {
      if (!navigatedAway.current) return;
      navigatedAway.current = false;
      setBusy(null);
      setError("");
      setShowCreateFields(false);
      setShowJoinFields(false);
    };
  }, []);

  // Displayed as before; scoring itself is always points per minute.
  // Game duration does not change the score rate, so it has no multiplier.
  const wordModifier = 5 / wordSeconds;
  const highlightModifier = highlightLast ? 1 : 1.5;
  const resetModifier = showReset ? 1 : 1.1;
  // Never dealing the same word twice is harder, so those games pay 1.3×.
  const reuseModifier = reuseWords ? 1 : 1.3;
  const totalModifier = wordModifier * highlightModifier * resetModifier * reuseModifier;

  async function playSolo() {
    setError("");
    setBusy("solo");
    try {
      const { id } = await createSingleGame({
        word_seconds: wordSeconds,
        game_seconds: gameSeconds,
        highlight_last: highlightLast,
        show_reset: showReset,
        reuse_words: reuseWords,
      });
      navigatedAway.current = true;
      router.push(`/game/single/${id}`);
    } catch (cause) {
      setError(messageFrom(cause, "Could not create a solo game."));
      setBusy(null);
    }
  }

  async function createRoom(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = roomName.trim();
    if (!name) {
      setError("Enter your name to create a room.");
      return;
    }

    setError("");
    setBusy("create");
    try {
      const result = await createMultiRoom({
        name,
        word_seconds: wordSeconds,
        game_seconds: gameSeconds,
        highlight_last: highlightLast,
        reuse_words: reuseWords,
        mode: multiMode,
        lives,
      });
      saveRoomCredentials(result.code, { token: result.token, name });
      navigatedAway.current = true;
      router.push(`/game/multi/${result.code}`);
    } catch (cause) {
      setError(messageFrom(cause, "Could not create a multiplayer room."));
      setBusy(null);
    }
  }

  async function joinRoom(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const code = joinCode.trim();
    const name = joinName.trim();
    if (!code || !name) {
      setError("Enter a room code and your name to join.");
      return;
    }

    setError("");
    setBusy("join");
    try {
      const previous = loadRoomCredentials(code.trim().toUpperCase());
      const result = await joinMultiRoom(code, name, previous?.token);
      saveRoomCredentials(result.code, { token: result.token, name });
      navigatedAway.current = true;
      router.push(`/game/multi/${result.code}`);
    } catch (cause) {
      setError(messageFrom(cause, "Could not join that room."));
      setBusy(null);
    }
  }
  return (
    <main className={styles.game}>
      <div className={`${styles.gameSettings} ${styles.menuSettings}`}>
        <h1 className={styles.menuTitle}>Game settings</h1>

        <div className={styles.gameSettingChild}>
          <label htmlFor="word-seconds">
            Time per word: <span>{wordSeconds}s</span>
          </label>
          <input
            id="word-seconds"
            type="range"
            min={1}
            max={10}
            value={wordSeconds}
            onChange={(event) => setWordSeconds(Number(event.target.value))}
          />
          <p className={styles.multiplierNote}>
            Score multiplier: <strong>{multiplier(wordModifier)}</strong>
          </p>
        </div>

        <div className={styles.gameSettingChild}>
          <label htmlFor="game-seconds">
            Game duration: <span>{gameSeconds}s</span>
          </label>
          <input
            id="game-seconds"
            type="range"
            min={1}
            max={180}
            value={gameSeconds}
            onChange={(event) => setGameSeconds(Number(event.target.value))}
          />
          <p className={styles.multiplierNote}>
            {multiMode === "vs"
              ? "VS has no overall game timer."
              : "Game length only changes how long you play."}
          </p>
        </div>

        <div className={styles.gameSettingChild}>
          <p className={styles.settingHeading}>Multiplayer mode</p>
          <div className={styles.modeToggle} role="group" aria-label="Multiplayer mode">
            <button
              type="button"
              className={`${styles.modeButton} ${multiMode === "coop" ? styles.modeActive : ""}`}
              aria-pressed={multiMode === "coop"}
              onClick={() => setMultiMode("coop")}
            >
              Co-op
            </button>
            <button
              type="button"
              className={`${styles.modeButton} ${multiMode === "vs" ? styles.modeActive : ""}`}
              aria-pressed={multiMode === "vs"}
              onClick={() => setMultiMode("vs")}
            >
              VS
            </button>
          </div>
          <p className={styles.multiplierNote}>
            {multiMode === "coop"
              ? "Shared timer and team score. No lives."
              : "Turn-based. No overall timer. Lives are on."}
          </p>
        </div>

        {multiMode === "vs" && (
          <div className={styles.gameSettingChild}>
            <label htmlFor="multi-lives">
              Lives each: <span>{lives}</span>
            </label>
            <input
              id="multi-lives"
              type="range"
              min={1}
              max={10}
              value={lives}
              onChange={(event) => setLives(Number(event.target.value))}
            />
            <p className={styles.multiplierNote}>Only a word-timer timeout removes a life.</p>
          </div>
        )}

        <div className={styles.gameSettingChild}>
          <label className={styles.checkLabel} htmlFor="highlight-last">
            Highlight last syllable <small>(default on)</small>
          </label>
          <input
            id="highlight-last"
            type="checkbox"
            checked={highlightLast}
            onChange={(event) => setHighlightLast(event.target.checked)}
          />
          <p className={styles.multiplierNote}>
            Score multiplier: <strong>{multiplier(highlightModifier)}</strong>
          </p>
        </div>

        <div className={styles.gameSettingChild}>
          <label className={styles.checkLabel} htmlFor="show-reset">
            Remove Reset button <small>(single-player only)</small>
          </label>
          <input
            id="show-reset"
            type="checkbox"
            checked={!showReset}
            onChange={(event) => setShowReset(!event.target.checked)}
          />
          <p className={styles.multiplierNote}>
            Score multiplier: <strong>{multiplier(resetModifier)}</strong>
          </p>
        </div>

        <div className={styles.gameSettingChild}>
          <label className={styles.checkLabel} htmlFor="reuse-words">
            Allow repeated answers <small>(default on)</small>
          </label>
          <input
            id="reuse-words"
            type="checkbox"
            checked={reuseWords}
            onChange={(event) => setReuseWords(event.target.checked)}
          />
          <p className={styles.multiplierNote}>
            Score multiplier: <strong>{multiplier(reuseModifier)}</strong>
          </p>
          <p className={styles.multiplierNote}>
            {reuseWords
              ? "The same answer can be submitted more than once."
              : "Answers you already submitted are rejected and listed during play."}
          </p>
        </div>

        {error && (
          <p className={`${styles.gameErrMsg} ${styles.menuError}`} role="alert">
            {error}
          </p>
        )}

        <div className={styles.gameCloseSettings}>
          <div className={styles.totalMultiplier} aria-live="polite">
            <span>Total score multiplier</span>
            <strong>{multiplier(totalModifier)}</strong>
          </div>
          <p className={styles.scoringNote}>
            Multipliers are shown for reference. Scores are always points per minute.
          </p>

          <div className={styles.menuActions}>
            <button
              className={styles.gameResetButton}
              onClick={() => void playSolo()}
              disabled={busy !== null}
            >
              {busy === "solo" ? "Starting…" : "Play solo"}
            </button>
            <button
              className={styles.secondaryButton}
              onClick={() => {
                setError("");
                setShowCreateFields((open) => !open);
                setShowJoinFields(false);
              }}
              disabled={busy !== null}
              aria-expanded={showCreateFields}
            >
              Create multiplayer room
            </button>
            <button
              className={styles.secondaryButton}
              onClick={() => {
                setError("");
                setShowJoinFields((open) => !open);
                setShowCreateFields(false);
              }}
              disabled={busy !== null}
              aria-expanded={showJoinFields}
            >
              Join multiplayer room
            </button>
          </div>

          {showCreateFields && (
            <form className={styles.menuInlineFields} onSubmit={(event) => void createRoom(event)}>
              <label className={styles.menuField} htmlFor="create-name">
                Your name
                <input
                  id="create-name"
                  type="text"
                  maxLength={30}
                  autoComplete="nickname"
                  placeholder="Your name"
                  value={roomName}
                  onChange={(event) => setRoomName(event.target.value)}
                />
              </label>
              <button className={styles.gameResetButton} type="submit" disabled={busy !== null}>
                {busy === "create" ? "Creating…" : "Create room"}
              </button>
            </form>
          )}

          {showJoinFields && (
            <form className={styles.menuInlineFields} onSubmit={(event) => void joinRoom(event)}>
              <label className={styles.menuField} htmlFor="join-code">
                Room code
                <input
                  id="join-code"
                  type="text"
                  maxLength={12}
                  placeholder="Room code"
                  value={joinCode}
                  onChange={(event) => setJoinCode(event.target.value)}
                />
              </label>
              <label className={styles.menuField} htmlFor="join-name">
                Your name
                <input
                  id="join-name"
                  type="text"
                  maxLength={30}
                  autoComplete="nickname"
                  placeholder="Your name"
                  value={joinName}
                  onChange={(event) => setJoinName(event.target.value)}
                />
              </label>
              <button className={styles.gameResetButton} type="submit" disabled={busy !== null}>
                {busy === "join" ? "Joining…" : "Join room"}
              </button>
            </form>
          )}

          <button className={styles.menuBackButton} onClick={() => router.push("/")}>
            Back to home
          </button>
        </div>
      </div>

      {busy && (
        <div className={styles.loadingOverlay} aria-busy="true">
          <LoadingIndicator label={busyLabels[busy]} detail="This usually takes a moment" />
        </div>
      )}
    </main>
  );
}
