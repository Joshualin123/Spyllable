import { Suspense } from "react";
import LoadingScreen from "../../../components/LoadingScreen";
import MultiGame from "./MultiGame";

export default function Page() {
  return (
    <Suspense fallback={<LoadingScreen label="Loading the room…" />}>
      <MultiGame />
    </Suspense>
  );
}
