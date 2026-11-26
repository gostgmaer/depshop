import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { AppShell } from "@/components/layout/app-shell";
import { safeNextPath } from "@/lib/api";
import { ServiceUnavailable } from "@/components/layout/service-unavailable";
import { getServerSession } from "@/lib/server-session";

export const metadata: Metadata = { robots: { index: false } };

/**
 * Account area (dashboard, watchlists, alerts, notifications, history, billing,
 * settings): the session cookie is verified with the API on every request (never
 * trusted by mere presence). Signed-out visitors go to /login?next=<path>.
 * The public shopping pages are in (shop).
 */
export default async function DashboardLayout({ children }: { children: ReactNode }) {
  const session = await getServerSession();
  const path = safeNextPath((await headers()).get("x-pathname"));
  // An API outage is not a sign-out: say so instead of sending the user to /login.
  if (session.state === "unavailable") return <ServiceUnavailable retryHref={path} />;
  if (session.state === "anonymous") redirect(`/login?next=${encodeURIComponent(path)}`);
  return <AppShell user={session.user}>{children}</AppShell>;
}
