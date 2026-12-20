import { Rubik_Spray_Paint } from "next/font/google";
import HomeAbout from "./components/HomeAbout";
import BackendGate from "./components/BackendGate";
import PlayButton from "./components/PlayButton";

const rubikSprayPaint = Rubik_Spray_Paint({
  subsets: ["latin"],
  weight: "400",
});

export default function Home() {
  return (
    <BackendGate>
      <main className="home">
      <div className="home-mid-container">
        <h1 className={`home-title ${rubikSprayPaint.className}`}>
          Spyll
          <span className="logo-dot">·</span>
          a
          <span className="logo-dot">·</span>
          ble
        </h1>
        <div className="home-mid-bottom-container">
          <PlayButton />
          <p className="home-disclaimer">
            Disclaimer: This site uses free hosting. It can have a delay of up to 50 seconds after
            the site has been inactive.
          </p>
          <HomeAbout />
        </div>
      </div>
      </main>
    </BackendGate>
  );
}
