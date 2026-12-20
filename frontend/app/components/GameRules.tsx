import styles from "./GameRules.module.css";

type GameRulesProps = {
  compact?: boolean;
};

export function GameRules({ compact = false }: GameRulesProps) {
  return (
    <section className={`${styles.rules} ${compact ? styles.compact : ""}`}>
      <p className={styles.lead}>Disclaimer: This website currently uses free hosting. There may be up to 50 seconds of delay when starting a game if no one has used the website recently.</p>
      
      <h2 className={styles.title}>How to play</h2>
      <p className={styles.lead}>Read this before you start.</p>

      <ol className={styles.list}>
        <li>
          Type a word that begins with the last syllable of the word shown. Each answer scores 1
          point per letter added after that syllable.
        </li>
        <li>Names of people, countries, places, and brands are not valid.</li>
        <li>Solo: score as many words as you can before the game timer ends.</li>
        <li>
          Co-op: take turns, share one team timer and one team score. A missed word passes to the
          next player and nobody loses a life.
        </li>
        <li>
          VS: no overall game timer. Turns rotate and each player starts with the room&apos;s lives.
          Only a word-timer timeout costs a life, and the next player must answer the same word.
          Every 100 points restores a life. At full lives, the points stay banked until you lose a
          life.
        </li>
      </ol>
      <p className={styles.note}>
        Invalid words only show an error. In multiplayer, wait for the “Your turn” banner before
        typing.
      </p>
    </section>
  );
}
