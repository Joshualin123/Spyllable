import BackendGate from "../components/BackendGate";
import Settings from "../components/Settings";

export default function Game() {

  return (
    <BackendGate>
      <Settings />
    </BackendGate>
  );
}
