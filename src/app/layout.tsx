import type { Metadata } from "next";
import { headers } from "next/headers";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { Toaster } from "sonner";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: {
    default: "Administration",
    template: "%s · MyWorldConnect",
  },
  description: "MyWorldConnect — Connect. Access. Thrive. Reliable hotspot, residential and business internet services with secure self-service and network management.",
  applicationName: "MyWorldConnect",
  keywords: ["MyWorldConnect", "internet service", "hotspot", "broadband", "customer portal", "network management"],
  authors: [{ name: "MyWorldConnect" }],
  icons: {
    icon: "/logo.svg",
    shortcut: "/logo.svg",
  },
  openGraph: {
    title: "MyWorldConnect",
    description: "Connect. Access. Thrive.",
    siteName: "MyWorldConnect",
    type: "website",
  },
  twitter: {
    card: "summary",
    title: "MyWorldConnect",
    description: "Connect. Access. Thrive.",
  },
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Force request-time rendering so Next.js can read the per-request CSP
  // nonce forwarded by src/proxy.ts and attach it to framework scripts.
  await headers();

  return (
    <html lang="en" suppressHydrationWarning>
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased bg-background text-foreground`}
      >
        {children}
        {/* Sonner stack — 19 console/portal components fire toast.* from sonner;
            the root layout previously mounted only the radix/shadcn Toaster,
            so every toast in the app was a silent no-op (§38 finding). The old
            radix toaster files stay in place unused. */}
        <Toaster richColors />
      </body>
    </html>
  );
}
