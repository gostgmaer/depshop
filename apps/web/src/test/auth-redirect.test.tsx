/** 3. Authentication redirects of the protected (dashboard) layout. */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import Layout from "@/app/(dashboard)/layout";

type Session =
  | { state: "user"; user: { id: string; email: string; name: string } }
  | { state: "anonymous" }
  | { state: "unavailable" };
const session = { value: { state: "anonymous" } as Session };
vi.mock("@/lib/server-session", () => ({
  getServerSession: vi.fn(async () => session.value),
}));
vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers({ "x-pathname": "/alerts" })),
}));

describe("protected layout", () => {
  it("sends signed-out visitors to /login with a safe next path", async () => {
    session.value = { state: "anonymous" };
    await expect(Layout({ children: null })).rejects.toThrow("NEXT_REDIRECT:/login?next=%2Falerts");
  });

  it("renders the app shell for a verified session", async () => {
    session.value = { state: "user", user: { id: "u1", email: "a@example.com", name: "Asha" } };
    const el = await Layout({ children: null });
    expect(el).toBeTruthy();
  });

  it("says the service is unavailable instead of signing the user out when the API can't answer", async () => {
    session.value = { state: "unavailable" };
    // No redirect to /login: the session was never found invalid.
    render(await Layout({ children: null }));
    expect(screen.getByRole("heading", { name: /can't reach DealMind/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Try again" })).toHaveAttribute("href", "/alerts");
  });
});
