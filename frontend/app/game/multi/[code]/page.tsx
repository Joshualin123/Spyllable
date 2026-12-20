import { Suspense } from "react";
import { connection } from "next/server";
import LoadingScreen from "../../../components/LoadingScreen";
import MultiGame from "./MultiGame";

async function ConnectionMarker() {
  await connection();
  return null;
}

export default function Page() {
  return (
    <Suspense fallback={<LoadingScreen label="Loading the room…" />}>
      <ConnectionMarker />
      <MultiGame />
    </Suspense>
  );
}
