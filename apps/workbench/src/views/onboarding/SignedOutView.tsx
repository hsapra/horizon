import { Button } from "../../components/Button";
import { HorizonLogo } from "../../components/HorizonLogo";

interface SignedOutViewProps {
  readonly orgName?: string;
  readonly onRetry: () => void;
}

export function SignedOutView({ orgName, onRetry }: SignedOutViewProps) {
  const workspace = orgName?.trim() || "Horizon";
  return (
    <main className="flex min-h-screen items-start justify-center bg-[var(--bg)] px-6 pt-[14vh]">
      <div className="w-full max-w-[440px]">
        <HorizonLogo size={40} variant="tile" className="mb-4" />
        <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-[var(--ink)]">
          Sign in to {workspace}
        </h1>
        <p className="mt-1.5 text-[13.5px] leading-[1.55] text-[var(--muted)]">
          Your session isn't active. Ask your workspace admin for a new invite link to sign back in.
        </p>
        <p className="mt-2 text-[13px] leading-[1.55] text-[var(--muted)]">
          Running this server? Use the sign-in link printed by{" "}
          <code className="font-mono-code text-[12px] text-[var(--ink-secondary)]">
            horizon start
          </code>
          .
        </p>
        <div className="mt-6 border-t border-[var(--border)] pt-5">
          <Button variant="secondary" onClick={onRetry}>
            Retry
          </Button>
        </div>
      </div>
    </main>
  );
}
