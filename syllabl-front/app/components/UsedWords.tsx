import styles from "../game/game.module.css";

type UsedWordsProps = {
  words: string[];
  variant?: "panel" | "bar";
};

/**
 * The answers already accepted in a no-reuse game, newest first. Starting words
 * are not listed: only words the players submitted are restricted.
 */
export function UsedWords({ words, variant = "panel" }: UsedWordsProps) {
  const played = [...words].reverse();
  const bar = variant === "bar";
  const list = (
    <ul
      className={`${styles.usedWordsList} ${bar ? styles.usedWordsGrid : ""}`}
      aria-label="Words already used"
    >
      {played.map((word) => (
        <li key={word} className={styles.usedWord}>
          {word}
        </li>
      ))}
    </ul>
  );

  if (!bar) {
    return (
      <>
        <h2 className={styles.sectionTitle}>Used words</h2>
        <p className={styles.usedWordsNote}>
          {played.length === 0
            ? "No words submitted yet"
            : `${played.length} submitted · no repeats`}
        </p>
        {played.length > 0 && list}
      </>
    );
  }

  return (
    <div className={styles.usedWordsBarContent}>
      <div className={styles.usedWordsBarHead}>
        <h2 className={styles.sectionTitle}>Used words</h2>
        <p className={styles.usedWordsNote}>
          {played.length === 0
            ? "No words submitted yet"
            : `${played.length} submitted · no repeats`}
        </p>
      </div>
      {played.length > 0 && list}
    </div>
  );
}
