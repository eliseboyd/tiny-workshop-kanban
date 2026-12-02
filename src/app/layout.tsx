import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import styles from "./layout.module.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

// Next does not apply basePath to metadata URLs (it renders them as written),
// and the board is served at tinywork.shop/kanban — so without the prefix the
// manifest and the touch icons resolve against the home hub at the apex and
// the installed app has no manifest at all. Spelled out, like MasterNav's hrefs.
export const metadata: Metadata = {
  title: "Tiny Workshop Kanban",
  description: "A beautiful kanban board for managing your tiny workshop projects",
  icons: {
    icon: [
      { url: '/kanban/favicon.ico', sizes: 'any' },
      { url: '/kanban/favicon.png', type: 'image/png' },
    ],
    apple: [
      { url: '/kanban/favicon-60@2x.png', sizes: '120x120', type: 'image/png' },
      { url: '/kanban/favicon-60@3x.png', sizes: '180x180', type: 'image/png' },
    ],
    other: [
      {
        rel: 'apple-touch-icon-precomposed',
        url: '/kanban/favicon-60@2x.png',
      },
    ],
  },
  manifest: '/kanban/site.webmanifest',
};

import { ThemeProvider } from "@/components/theme-provider";
import { ConfirmProvider } from "@/components/ui/confirm-dialog";
import { OfflineMode } from "@/components/offline-mode";
import MasterNav from "@eliseboyd/design/nav";
import { createClient } from "@/utils/supabase/server";
import { getAllowedUserIds } from "@/utils/supabase/env";

function requestTime(): number {
  return Date.now();
}

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;

  // Only decides what the nav's account corner shows. Middleware is the gate;
  // a wrong answer here costs an avatar, never access.
  const claims = await (async () => {
    const allowed = getAllowedUserIds();
    if (!allowed) return null;
    try {
      const supabase = await createClient();
      const { data } = await supabase.auth.getClaims();
      const c = data?.claims;
      return typeof c?.sub === "string" && allowed.has(c.sub) ? c : null;
    } catch {
      return null;
    }
  })();
  // When this request was rendered. Read here, after the cookies above
  // made the render per-request, and outside the JSX: it is a fact about
  // the request, like the claims, not something a re-render recomputes.
  const renderedAt = requestTime();
  // The JWT is the only identity source in the suite — set user_metadata.name
  // / .avatar_url in Supabase to change what renders.
  const meta = (claims?.user_metadata ?? {}) as { name?: string; avatar_url?: string };
  const navUser = claims
    ? {
        name: meta.name ?? (claims.email as string | undefined)?.split("@")[0] ?? "account",
        avatarUrl: meta.avatar_url,
      }
    : null;

  return (
    <html lang="en" suppressHydrationWarning>
      {/* Start the TLS handshake to Supabase (auth + storage images) during
          HTML parse instead of on first fetch. React hoists this to <head>. */}
      {supabaseUrl && <link rel="preconnect" href={supabaseUrl} crossOrigin="anonymous" />}
      <body
        className={`${geistSans.variable} ${geistMono.variable} ${styles.body}`}
      >
        <ThemeProvider
          attribute="class"
          defaultTheme="system"
          enableSystem
          disableTransitionOnChange
      >
        {/* Base UI portals mount on <body>, outside this wrapper; isolating it
            keeps them above anything in the app regardless of z-index. */}
        <div className={styles.root}>
        {/* MasterNav renders plain <a>/<form action> — Next's basePath is not
            applied to those, so the /kanban prefix is spelled out here. */}
        <MasterNav
          current="kanban"
          user={navUser}
          signInHref="/kanban/login"
          signOutAction="/kanban/auth/signout"
        />
        <ConfirmProvider>{children}</ConfirmProvider>
        {/* Offline mode: the service worker that keeps the last-seen board
            and the status pill bottom-left. Signed in only — the login page
            is never cached and has nothing to queue. The timestamp is this
            render's, so a copy the worker serves later knows how old it is
            and catches up. */}
        {claims ? <OfflineMode renderedAt={renderedAt} /> : null}
        </div>
        </ThemeProvider>
      </body>
    </html>
  );
}
