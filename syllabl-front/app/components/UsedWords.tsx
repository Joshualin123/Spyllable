import styles from "../game/game.module.css";

/**
 * The answers already accepted in a no-reuse game, newest first. Starting words
 * are not listed: only words the players submitted are restricted.
 */
export function UsedWords({ words }: { words: string[] }) {
  const played = [...words].reverse();

  return (
    <>
      <h2 className={styles.sectionTitle}>Used words</h2>
      <p className={styles.usedWordsNote}>
        {played.length === 0
          ? "No words submitted yet"
          : `${played.length} submitted · no repeats`}
      </p>
      {played.length > 0 && (
        <ul className={styles.usedWordsList} aria-label="Words already used">
          {played.map((word) => (
            <li key={word} className={styles.usedWord}>
              {word}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
