import { Suspense } from "react";
import { connection } from "next/server";
import LoadingScreen from "../../../components/LoadingScreen";
import SingleGame from "./SingleGame";

async function ConnectionMarker() {
  await connection();
  return null;
}

export default function Page() {
  return (
    <Suspense fallback={<LoadingScreen label="Loading your solo game…" />}>
      <ConnectionMarker />
      <SingleGame />
    </Suspense>
  );
}
