import styles from "../game/game.module.css";

type LoadingIndicatorProps = {
  label: string;
  detail?: string;
};

export function LoadingIndicator({ label, detail }: LoadingIndicatorProps) {
  return (
    <div className={styles.loadingCard} role="status" aria-live="polite">
      <span className={styles.loadingSpinner} aria-hidden="true" />
      <p className={styles.loadingText}>{label}</p>
      {detail ? <p className={styles.loadingDetail}>{detail}</p> : null}
    </div>
  );
}

type LoadingScreenProps = LoadingIndicatorProps;

export default function LoadingScreen(props: LoadingScreenProps) {
  return (
    <main className={styles.game} aria-busy="true">
      <LoadingIndicator {...props} />
    </main>
  );
}
