import styles from "../game/game.module.css";

/**
 * The current word. When highlighting is on, its final syllable is coloured so
 * players can see which letters their next word has to start with.
 */
export function WordDisplay({
  word,
  lastSyllable,
  highlight,
}: {
  word: string;
  lastSyllable: string;
  highlight: boolean;
}) {
  const splitAt = word.length - lastSyllable.length;
  const canHighlight =
    highlight &&
    lastSyllable.length > 0 &&
    splitAt >= 0 &&
    word.slice(splitAt).toLowerCase() === lastSyllable.toLowerCase();

  return (
    <div className={styles.gameOldWordContainer} aria-label={`Starting word: ${word}`}>
      {canHighlight ? (
        <>
          {word.slice(0, splitAt)}
          <span className={styles.highlightedSyllable}>{word.slice(splitAt)}</span>
        </>
      ) : (
        word
      )}
    </div>
  );
}
