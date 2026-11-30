"use client";

import { useCallback, useEffect, useState, useRef, type FormEvent } from "react";
import { useParams, useRouter } from "next/navigation";
import styles from "../../game.module.css";
import LoadingScreen from "../../../components/LoadingScreen";
import {
  ApiError,
  createSingleGame,
  formatScore,
  getSingleState,
  secondsFromDeadline,
  skipSingleWord,
  startSingleGame,
  submitSingleAnswer,
  type SingleState,
} from "../../../lib/api";

type FeedbackKind = "info" | "error" | "success";

function messageFrom(error: unknown, fallback: string): string {
  if (error instanceof ApiError || error instanceof Error) return error.message;
  return fallback;
}

export default function SingleGame() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const router = useRouter();

  const [state, setState] = useState<SingleState | null>(null);
  const [loadError, setLoadError] = useState("");
  const [input, setInput] = useState("");
  const [feedback, setFeedback] = useState("");
  const [feedbackKind, setFeedbackKind] = useState<FeedbackKind>("info");
  const [countdown, setCountdown] = useState(3);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const status = state?.status;

  const report = useCallback((message: string, kind: FeedbackKind = "info") => {
    setFeedback(message);
    setFeedbackKind(kind);
  }, []);

  //Autofocus input box
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (status === "active" && !busy) {
      inputRef.current?.focus();
    }
  }, [status, busy, state?.word]);

  // Load the session. Each tab/device gets its own id, so games never interfere.
  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    void getSingleState(id)
      .then((initial) => {
        if (!cancelled) setState(initial);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setLoadError(
          cause instanceof ApiError && cause.status === 404
            ? "This game session was not found. It may have expired."
            : messageFrom(cause, "Could not load the game."),
        );
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  // Three-second countdown, then the server starts the game authoritatively.
  useEffect(() => {
    if (!id || status !== "waiting" || loadError) return;
    let cancelled = false;
    const startedAt = Date.now();

    const timer = window.setInterval(() => {
      if (cancelled) return;

      const remaining = Math.max(0, 3 - (Date.now() - startedAt) / 1000);
      setCountdown(Number(remaining.toFixed(1)));

      if (remaining > 0) return;

      window.clearInterval(timer);
      void startSingleGame(id)
        .then((next) => {
          if (!cancelled) {
            setState(next);
            report("");
          }
        })
        .catch((cause: unknown) => {
          if (!cancelled) setLoadError(messageFrom(cause, "Could not start the game."));
        });
    }, 50);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [id, status, loadError, report]);

  // Server-authoritative state while active.
  useEffect(() => {
    if (!id || status !== "active") return;
    let cancelled = false;
    const poll = async () => {
      try {
        const next = await getSingleState(id);
        if (!cancelled) setState(next);
      } catch (cause) {
        if (!cancelled && cause instanceof ApiError && cause.status === 404) {
          setLoadError("This game session was not found. It may have expired.");
        }
      }
    };
    const timer = window.setInterval(() => void poll(), 250);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [id, status]);

  // Smooth per word countdown
  useEffect(() => {
    if (status !== "active") return;
    const timer = window.setInterval(() => setNow(Date.now()), 10);
    return () => window.clearInterval(timer);
  }, [status]);

  async function submitAnswer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const word = input.trim();
    if (!word || !id || status !== "active" || busy) return;

    setBusy(true);
    try {
      const result = await submitSingleAnswer(id, word);
      setInput("");
      if (result.ok) {
        setState(result.state);
        report(result.message || "Valid", "success");
      } else {
        report(result.message, "error");
      }
    } catch (cause) {
      report(messageFrom(cause, "Could not submit your word."), "error");
    } finally {
      setBusy(false);
    }
  }

  async function skip() {
    if (!id || status !== "active" || busy) return;
    setBusy(true);
    try {
      setState(await skipSingleWord(id));
      report("New word loaded.", "info");
    } catch (cause) {
      report(messageFrom(cause, "Could not load a new word."), "error");
    } finally {
      setBusy(false);
    }
  }

  async function playAgain() {
    if (!state || busy) return;
    setBusy(true);
    try {
      const { id: nextId } = await createSingleGame(state.settings);
      router.push(`/game/single/${nextId}`);
    } catch (cause) {
      report(messageFrom(cause, "Could not start another game."), "error");
      setBusy(false);
    }
  }

  if (!id || loadError) {
    return (
      <main className={styles.game}>
        <div className={`${styles.gameSettings} ${styles.statusPanel}`} role="alert">
          <h1 className={styles.menuTitle}>Game unavailable</h1>
          <p>{!id ? "This game link is missing a session id." : loadError}</p>
          <button className={styles.gameResetButton} onClick={() => router.push("/game")}>
            Back to menu
          </button>
        </div>
      </main>
    );
  }

  if (!state) {
    return <LoadingScreen label="Loading your solo game…" detail="Fetching your word and timer" />;
  }

  const finished = status === "finished";
  const gameRemaining = secondsFromDeadline(state.ends_at, state.remaining_seconds, now);
  const wordRemaining = secondsFromDeadline(state.word_ends_at, state.word_remaining_seconds, now);
  const wordPercent = Math.min(
    100,
    Math.max(0, (wordRemaining / Math.max(1, state.settings.word_seconds)) * 100),
  );
  const liveScore = formatScore(
    finished ? state.final_score_per_minute ?? state.score_per_minute : state.score_per_minute,
  );
  const last = state.last_syllable;
  const splitAt = state.word.length - last.length;
  const canHighlight =
    state.settings.highlight_last &&
    last.length > 0 &&
    splitAt >= 0 &&
    state.word.slice(splitAt).toLowerCase() === last.toLowerCase();

  return (
    <main className={styles.game}>
      <button
        className={`${styles.menuBackButton} ${styles.cornerBackButton}`}
        onClick={() => router.push("/game")}
      >
        ← Menu
      </button>

      <p className={styles.gameTimer} aria-label={`${gameRemaining.toFixed(1)} seconds left`}>
        {gameRemaining.toFixed(1)}
      </p>

      <div className={styles.gameStats} aria-live="polite">
        <div className={styles.gameStat}>
          <span>{finished ? "Final score/min" : "Score/min"}</span>
          <strong>{liveScore}</strong>
        </div>
        <div className={styles.gameStat}>
          <span>Points</span>
          <strong>{state.points}</strong>
        </div>
        <div className={styles.gameStat}>
          <span>Round</span>
          <strong>{state.round}</strong>
        </div>
      </div>

      <div className={styles.gameMidContainer}>
        <p
          className={`${styles.gameErrMsg} ${
            feedbackKind === "error"
              ? styles.feedbackError
              : feedbackKind === "success"
                ? styles.feedbackSuccess
                : styles.feedbackInfo
          }`}
          role="status"
          aria-live="polite"
        >
          {feedback}
        </p>

        <div className={styles.gameOldWordContainer} aria-label={`Starting word: ${state.word}`}>
          {canHighlight ? (
            <>
              {state.word.slice(0, splitAt)}
              <span className={styles.highlightedSyllable}>{state.word.slice(splitAt)}</span>
            </>
          ) : (
            state.word
          )}
        </div>

        <div
          className={styles.gameBarTrack}
          role="progressbar"
          aria-label="Time left for this word"
          aria-valuemin={0}
          aria-valuemax={state.settings.word_seconds}
          aria-valuenow={Number(wordRemaining.toFixed(3))}
        >
          <div className={styles.gameBar} style={{ width: `${wordPercent}%` }} />
        </div>

        <form className={styles.answerForm} onSubmit={(event) => void submitAnswer(event)}>
          <label className={styles.visuallyHidden} htmlFor="single-answer">
            Enter a word starting with the highlighted syllable
          </label>
          <input
            ref={inputRef}
            id="single-answer"
            className={styles.gameNewWordContainer}
            type="text"
            autoComplete="off"
            autoFocus
            placeholder="Enter word here..."
            value={input}
            disabled={status !== "active" || busy}
            onChange={(event) => setInput(event.target.value)}
          />
        </form>

        {state.settings.show_reset && (
          <button
            className={styles.gameWordResetButton}
            onClick={() => void skip()}
            disabled={status !== "active" || busy}
          >
            Reset Word
          </button>
        )}
      </div>

      {status === "waiting" &&
        (countdown > 0 ? (
          <div className={styles.gameCountdown} aria-live="assertive">
            {countdown}
          </div>
        ) : (
          <div
            className={`${styles.gameCountdown} ${styles.gameStarting}`}
            role="status"
            aria-live="polite"
          >
            <span className={styles.loadingSpinner} aria-hidden="true" />
            <span>Starting game…</span>
          </div>
        ))}

      {finished && (
        <div className={styles.gameEndPopUp} role="dialog" aria-label="Game over">
          <h2 className={styles.resultsTitle}>Game over!</h2>
          <p className={styles.gameScore}>Score/min: {liveScore}</p>
          <p className={styles.resultsDetail}>Total score: {state.points}</p>
          <div className={styles.gameActions}>
            <button className={styles.gameResetButton} onClick={() => void playAgain()} disabled={busy}>
              {busy ? "Starting…" : "Play again"}
            </button>
            <button className={styles.secondaryButton} onClick={() => router.push("/game")}>
              Back to menu
            </button>
          </div>
        </div>
      )}
    </main>
  );
}
