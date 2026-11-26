/**
 * Shown by the private layouts when the API could not answer the session check (down, slow,
 * overloaded). Not a sign-out: the visitor's session cookie is untouched, so "Try again"
 * simply loads the same page once the service is back. It contains no user data.
 */
export function ServiceUnavailable({ retryHref }: { retryHref: string }) {
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col items-start justify-center gap-4 px-6 py-12">
      <p className="rounded-full border border-warning/30 bg-warning-soft px-3 py-1 text-xs font-medium text-warning">
        Temporarily unavailable
      </p>
      <h1 className="text-2xl font-semibold tracking-tight">We can't reach DealMind right now</h1>
      <p className="text-muted-foreground">
        We couldn't check your session because our servers aren't responding. You have not been
        signed out and nothing on your account has changed.
      </p>
      <p className="text-muted-foreground">Please try again in a moment.</p>
      <a
        href={retryHref}
        className="inline-flex h-11 items-center rounded-lg bg-primary px-5 text-sm font-medium text-primary-foreground"
      >
        Try again
      </a>
    </main>
  );
}
