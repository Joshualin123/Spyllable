import { Suspense } from "react";
import LoadingScreen from "../../../components/LoadingScreen";
import SingleGame from "./SingleGame";

export default function Page() {
  return (
    <Suspense fallback={<LoadingScreen label="Loading your solo game…" />}>
      <SingleGame />
    </Suspense>
  );
}
