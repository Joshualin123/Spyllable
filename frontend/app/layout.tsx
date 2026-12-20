import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  metadataBase: new URL("https://www.playsyllabl.net"),

  title: "Spyllable – Single and Multiplayer Syllable Word Game",

  description:
    "Free single/multiplayer syllable word-chain game. Challenge yourself in Solo, compete with friends in VS, or work together in Co-op.",

  alternates: {
    canonical: "/",
  },

  openGraph: {
    title: "Spyllable – Single and Multiplayer Syllable Word Game",
    description:
      "Free single/multiplayer syllable word-chain game. Challenge yourself in Solo, compete with friends in VS, or work together in Co-op.",
    siteName: "Spyllable",
    url: "https://www.playsyllabl.net",
    type: "website",
  },
};
export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}>
      <head>
        <script
          async
          src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-5487855087179282"
          crossOrigin="anonymous"
        />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify({
              "@context": "https://schema.org",
              "@type": "WebSite",
              name: "Lexora",
              url: "https://playsyllabl.net",
            }),
          }}
        />
      </head>
      <body className="min-h-full flex flex-col">
        {children}
      </body>
    </html>
  );
}
