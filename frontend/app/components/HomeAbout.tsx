export default function HomeAbout() {
  return (
    <section className="home-about" aria-labelledby="home-about-title">
      <h2 id="home-about-title" className="home-about-title">
        What is Spyll·a·ble?
      </h2>
      <p>
        Spyll·a·ble is a free multiplayer word-chain game where players take turns creating words
        using syllables from previously submitted words.
      </p>
      <p>
        Unlike traditional word games, players must think about syllable combinations rather than
        simply matching letters. This creates a fast-paced word game that challenges vocabulary,
        spelling, and quick thinking.
      </p>
      <h3 className="home-about-heading">Game Modes</h3>
      <dl className="home-about-modes">
        <dt>Solo Mode</dt>
        <dd>
          Practice your vocabulary and syllable recognition at your own pace. Challenge yourself to
          find words and keep your word chain going.
        </dd>
        <dt>Co-op Mode</dt>
        <dd>
          Team up with other players and work together to maintain a continuous chain of words.
          Coordinate your answers and see how long your team can last.
        </dd>
        <dt>VS Mode</dt>
        <dd>
          Compete against other players in a multiplayer word-chain challenge. Test your vocabulary
          and quick thinking against your friends.
        </dd>
      </dl>
      <h3 className="home-about-heading">How to Play</h3>
      <ol className="home-about-list">
        <li>Start with a word and identify its syllables.</li>
        <li>Use an eligible syllable from the previous word to create your next word.</li>
        <li>Take turns finding valid words before time runs out.</li>
        <li>Keep the chain going for as long as possible!</li>
      </ol>
      <p>
        Spyll·a·ble is designed to make vocabulary practice fun through competitive and cooperative
        multiplayer gameplay.
      </p>
    </section>
  );
}
