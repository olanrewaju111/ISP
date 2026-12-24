import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Customer",
};

export default function CustomerPortalLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return children;
}
