"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useParams, useRouter } from "next/navigation";
import styles from "../../game.module.css";
import BackendGate from "../../../components/BackendGate";
import LoadingScreen from "../../../components/LoadingScreen";
import { UsedWords } from "../../../components/UsedWords";
import { WordDisplay } from "../../../components/WordDisplay";
import {
  ApiError,
  armSingleWord,
  createSingleGame,
  formatScore,
  getSingleState,
  secondsFromDeadline,
  serverClockOffset,
  skipSingleWord,
  startSingleGame,
  submitSingleAnswer,
  timeoutSingleWord,
  type SingleState,
} from "../../../lib/api";

/** Seconds the pre-game countdown runs before the server starts the game. */
const COUNTDOWN_SECONDS = 3;
/** How often the countdown is redrawn while it runs. */
const COUNTDOWN_TICK_MS = 50;
/** Longest wait between state refreshes. */
const POLL_INTERVAL_MS = 250;
/** Slack added after a deadline so the server has surely moved on. */
const DEADLINE_SLACK_MS = 20;

type FeedbackKind = "info" | "error" | "success";

interface Feedback {
  text: string;
  kind: FeedbackKind;
}

const NO_FEEDBACK: Feedback = { text: "", kind: "info" };

type Hold =
  | { kind: "timeout" }
  | { kind: "submit"; word: string; remaining: number };

/** Colour for each kind of feedback line. */
const FEEDBACK_CLASS: Record<FeedbackKind, string> = {
  error: styles.feedbackError,
  success: styles.feedbackSuccess,
  info: styles.feedbackInfo,
};

function messageFrom(error: unknown, fallback: string): string {
  if (error instanceof ApiError || error instanceof Error) return error.message;
  return fallback;
}

function wordSecondsLeft(
  hold: Hold | null,
  wordEndsAt: number | null,
  wordSeconds: number,
  now: number,
): number {
  if (hold?.kind === "timeout") return 0;
  if (hold?.kind === "submit") return hold.remaining;
  if (wordEndsAt == null) return wordSeconds;
  return Math.max(0, (wordEndsAt - now) / 1000);
}

export default function SingleGame() {
  return (
    <BackendGate>
      <SingleGameRoom />
    </BackendGate>
  );
}

function SingleGameRoom() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const router = useRouter();

  const [state, setState] = useState<SingleState | null>(null);
  const [loadError, setLoadError] = useState("");
  const [input, setInput] = useState("");
  const [feedback, setFeedback] = useState<Feedback>(NO_FEEDBACK);
  const [countdown, setCountdown] = useState(COUNTDOWN_SECONDS);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [hold, setHold] = useState<Hold | null>(null);
  // The game clock while a word loads and its clock is armed. The server gives
  // the waiting time back once the word is armed, so the clock is held at the
  // value from before the wait instead of dipping and then jumping back up.
  const [gameClockHold, setGameClockHold] = useState<number | null>(null);
  // Local deadline for the word on screen. It starts only once that word is shown.
  const [wordEndsAt, setWordEndsAt] = useState<number | null>(null);

  const busyRef = useRef(false);
  const lastWordRef = useRef("");
  const inputRef = useRef<HTMLInputElement>(null);
  const clockKeyRef = useRef("");
  const expiringRef = useRef(false);
  const wordEndsAtRef = useRef<number | null>(null);
  // Difference between this browser's clock and the server's, so the game
  // clock can be drawn from the server's deadline during render.
  const [serverOffset, setServerOffset] = useState(0);
  // The visible game clock, kept for handlers that freeze it while a word loads.
  const gameRemainingRef = useRef(0);
  // Latest reset handler, so the space-bar hotkey never calls a stale one.
  const resetRef = useRef<() => void>(() => {});

  const status = state?.status;

  const report = useCallback((text: string, kind: FeedbackKind = "info") => {
    setFeedback({ text, kind });
  }, []);

  // Keep the ref in step with the state, so timers never read a stale value.
  const markBusy = useCallback((value: boolean) => {
    busyRef.current = value;
    setBusy(value);
  }, []);

  const applyServerState = useCallback((next: SingleState) => {
    setServerOffset(serverClockOffset(next.server_now));
    setState(next);
  }, []);

  // Autofocus the input whenever a word is ready to be answered.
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
        if (!cancelled) applyServerState(initial);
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
  }, [applyServerState, id]);

  // Three-second countdown, then the server starts the game authoritatively.
  useEffect(() => {
    if (!id || status !== "waiting" || loadError) return;
    let cancelled = false;
    const startedAt = Date.now();

    const timer = window.setInterval(() => {
      if (cancelled) return;

      const remaining = Math.max(0, COUNTDOWN_SECONDS - (Date.now() - startedAt) / 1000);
      setCountdown(Number(remaining.toFixed(1)));

      if (remaining > 0) return;

      window.clearInterval(timer);
      void startSingleGame(id)
        .then((next) => {
          if (!cancelled) {
            applyServerState(next);
            report("");
          }
        })
        .catch((cause: unknown) => {
          if (!cancelled) setLoadError(messageFrom(cause, "Could not start the game."));
        });
    }, COUNTDOWN_TICK_MS);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [applyServerState, id, status, loadError, report]);

  // An error describes the word it was reported for, so a new word makes it obsolete.
  const clearStaleError = useCallback((word: string) => {
    if (word === lastWordRef.current) return;
    lastWordRef.current = word;
    setFeedback((current) => (current.kind === "error" ? NO_FEEDBACK : current));
  }, []);

  // Server-authoritative state while the game is active. The heartbeat is short,
  // and it also shortens to the current word's remaining time, so an expired
  // word is replaced right away instead of at the next heartbeat.
  useEffect(() => {
    if (!id || status !== "active") return;
    let cancelled = false;
    let timer: number | undefined;

    function schedule(delayMs: number) {
      timer = window.setTimeout(() => void poll(), Math.max(delayMs, DEADLINE_SLACK_MS));
    }

    async function poll() {
      if (cancelled) return;

      // Never race a submission: its response is newer than anything a poll sees.
      if (busyRef.current) {
        schedule(POLL_INTERVAL_MS);
        return;
      }

      try {
        const next = await getSingleState(id);
        if (cancelled) return;
        clearStaleError(next.word);
        applyServerState(next);
        const wordLeft = secondsFromDeadline(next.word_ends_at, next.word_remaining_seconds);
        schedule(Math.min(POLL_INTERVAL_MS, wordLeft * 1000 + DEADLINE_SLACK_MS));
      } catch (cause) {
        if (cancelled) return;
        if (cause instanceof ApiError && cause.status === 404) {
          setLoadError("This game session was not found. It may have expired.");
          return;
        }
        schedule(POLL_INTERVAL_MS);
      }
    }

    schedule(POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [applyServerState, clearStaleError, id, status]);

  useEffect(() => {
    wordEndsAtRef.current = wordEndsAt;
  }, [wordEndsAt]);

  useEffect(() => {
    gameRemainingRef.current = secondsFromDeadline(
      state?.ends_at ?? null,
      state?.remaining_seconds ?? 0,
      Date.now() - serverOffset,
    );
  }, [now, serverOffset, state]);

  // Smooth countdown for the game clock and the on-screen word clock.
  useEffect(() => {
    if (status !== "active") return;
    const timer = window.setInterval(() => setNow(Date.now()), 10);
    return () => window.clearInterval(timer);
  }, [status]);

  // wait til word appears before starting game clock.
  // The game clock stays held until that call returns, because arming is what gives
  // the waiting time back on the server; releasing it any earlier would show the
  // clock dip during the wait and then jump back up.
  useEffect(() => {
    if (!id || !state || state.status !== "active" || hold) return;
    const key = `${state.round}:${state.word}`;
    if (clockKeyRef.current === key) return;
    clockKeyRef.current = key;
    setWordEndsAt(Date.now() + state.settings.word_seconds * 1000);
    setGameClockHold((current) => current ?? gameRemainingRef.current);
    void armSingleWord(id, state.round)
      .then((next) => {
        // A submission in flight is newer than this response.
        if (!busyRef.current) applyServerState(next);
      })
      .catch(() => {
        // The visible clock still runs. The server has its own fallback if this is lost.
      })
      .finally(() => setGameClockHold(null));
  }, [applyServerState, hold, id, state]);

  //when word expires
  const expireWord = useCallback(async () => {
    if (!id || expiringRef.current || busyRef.current) return;
    const round = state?.round;
    if (round == null) return;
    expiringRef.current = true;
    markBusy(true);
    clockKeyRef.current = "";
    setInput("");
    setWordEndsAt(null);
    setGameClockHold(gameRemainingRef.current);
    setHold({ kind: "timeout" });
    try {
      applyServerState(await timeoutSingleWord(id, round));
      report("Time's up", "info");
    } catch (cause) {
      report(messageFrom(cause, "Could not load the next word."), "error");
      setGameClockHold(null);
    } finally {
      setHold(null);
      markBusy(false);
      expiringRef.current = false;
    }
  }, [applyServerState, id, markBusy, report, state?.round]);

  useEffect(() => {
    if (status !== "active" || wordEndsAt == null || hold) return;
    const delay = Math.max(0, wordEndsAt - Date.now());
    const timer = window.setTimeout(() => {
      void expireWord();
    }, delay);
    return () => window.clearTimeout(timer);
  }, [expireWord, hold, status, wordEndsAt]);

  async function submitAnswer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const word = input.trim();
    if (!word || !id || !state || status !== "active" || busyRef.current || hold) return;

    const remaining =
      wordEndsAtRef.current == null
        ? state.settings.word_seconds
        : Math.max(0, (wordEndsAtRef.current - Date.now()) / 1000);

    setInput("");
    setWordEndsAt(null);
    setGameClockHold(gameRemainingRef.current);
    setHold({ kind: "submit", word, remaining });
    markBusy(true);
    try {
      const result = await submitSingleAnswer(id, word, remaining);
      if (result.ok) {
        clockKeyRef.current = "";
        applyServerState(result.state);
        if (result.points > 0) report(result.message || "Valid", "success");
        else report(result.message || "Time's up", "info");
      } else {
        report(result.message, "error");
        const resume = result.resume_seconds > 0 ? result.resume_seconds : remaining;
        setWordEndsAt(Date.now() + resume * 1000);
        setGameClockHold(null);
      }
    } catch (cause) {
      report(messageFrom(cause, "Could not submit your word."), "error");
      setWordEndsAt(Date.now() + remaining * 1000);
      setGameClockHold(null);
    } finally {
      setHold(null);
      markBusy(false);
    }
  }

  async function skip() {
    if (!id || !state || status !== "active" || busy || hold) return;
    markBusy(true);
    clockKeyRef.current = "";
    setWordEndsAt(null);
    setGameClockHold(gameRemainingRef.current);
    setHold({ kind: "timeout" });
    try {
      applyServerState(await skipSingleWord(id, state.round));
      report("New word loaded.", "info");
    } catch (cause) {
      report(messageFrom(cause, "Could not load a new word."), "error");
      setGameClockHold(null);
    } finally {
      setHold(null);
      markBusy(false);
    }
  }

  useEffect(() => {
    resetRef.current = () => void skip();
  });

  // Space resets the word, including while the answer is being typed: a space
  // is never part of a valid answer. Focused buttons keep their own space key.
  useEffect(() => {
    if (status !== "active" || state?.settings.show_reset === false) return;

    function onKeyDown(event: KeyboardEvent) {
      if (event.code !== "Space" || event.repeat) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("button, a, select, textarea, input[type=checkbox]")) return;
      event.preventDefault();
      resetRef.current();
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [state?.settings.show_reset, status]);

  async function playAgain() {
    if (!state || busy) return;
    markBusy(true);
    setGameClockHold(null);
    try {
      const { id: nextId } = await createSingleGame(state.settings);
      router.push(`/game/single/${nextId}`);
    } catch (cause) {
      report(messageFrom(cause, "Could not start another game."), "error");
      markBusy(false);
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
  const reuseDisabled = state.settings.reuse_words === false;
  const layoutClass = reuseDisabled
    ? `${styles.singleLayout} ${styles.singleLayoutWithWords}`
    : styles.singleLayout;
  const gameRemaining =
    status === "active" && gameClockHold != null
      ? gameClockHold
      : secondsFromDeadline(
          state.ends_at,
          state.remaining_seconds,
          now - serverOffset,
        );
  const wordRemaining = wordSecondsLeft(
    hold,
    wordEndsAt,
    state.settings.word_seconds,
    now,
  );
  const wordPercent = Math.min(
    100,
    Math.max(0, (wordRemaining / Math.max(1, state.settings.word_seconds)) * 100),
  );
  const liveScore = formatScore(
    finished ? (state.final_score_per_minute ?? state.score_per_minute) : state.score_per_minute,
  );

  return (
    <main
      className={`${styles.game} ${styles.singleGame} ${
        reuseDisabled ? styles.singleGameWithWords : ""
      }`}
    >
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

      <div className={layoutClass}>
        <div className={styles.gameMidContainer}>
          <p
            className={`${styles.gameErrMsg} ${FEEDBACK_CLASS[feedback.kind]}`}
            role="status"
            aria-live="polite"
          >
            {feedback.text}
          </p>

          <div className={styles.wordStage}>
            {hold?.kind === "submit" && (
              <p className={styles.submittedChip} role="status" aria-live="polite">
                Verifying “{hold.word}”…
              </p>
            )}

            {hold?.kind === "timeout" ? (
              <div className={styles.wordPending} role="status" aria-live="polite">
                <span className={styles.loadingSpinner} aria-hidden="true" />
                <span>Next word…</span>
              </div>
            ) : (
              <WordDisplay
                word={state.word}
                lastSyllable={state.last_syllable}
                highlight={state.settings.highlight_last}
              />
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
              inputMode="text"
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="send"
              autoFocus
              placeholder="Enter word here..."
              value={input}
              // Read-only instead of disabled while a word loads: disabling a
              // focused field makes phones close the on-screen keyboard.
              disabled={status !== "active"}
              readOnly={busy || hold !== null}
              onChange={(event) => setInput(event.target.value)}
            />
            <button type="submit" className={styles.visuallyHidden}>
              Submit word
            </button>
          </form>

          {state.settings.show_reset && (
            <button
              className={styles.gameWordResetButton}
              onClick={() => void skip()}
              // Do not take focus from the answer field, or the phone keyboard closes.
              onMouseDown={(event) => event.preventDefault()}
              disabled={status !== "active" || busy || hold !== null}
              aria-keyshortcuts="Space"
              title="Reset the word (Space)"
            >
              Reset Word
              <kbd className={styles.resetWordKey} aria-hidden="true">
                Space
              </kbd>
            </button>
          )}
        </div>
        {reuseDisabled && (
          <aside className={styles.usedWordsPanel} aria-label="Words already used">
            <UsedWords words={state.used_words ?? []} />
          </aside>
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
            <button
              className={styles.gameResetButton}
              onClick={() => void playAgain()}
              disabled={busy}
            >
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
