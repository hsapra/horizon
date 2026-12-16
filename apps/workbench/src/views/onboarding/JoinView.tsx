import { useState } from "react";
import type { ApiError, ControlPlane, JoinSession } from "../../api/controlPlane";
import { Button } from "../../components/Button";
import { ConnectorsAndMcpPanel } from "../shared/ConnectorsAndMcpPanel";
import { ROLE_LABEL, decodeInvite, joinErrorCopy } from "./setupFlow";

interface JoinViewProps {
  readonly token: string;
  readonly orgName: string;
  readonly api: ControlPlane;
  readonly onTokenReady?: (sessionToken: string | null) => void;
  readonly onJoined: (session: JoinSession) => Promise<void> | void;
}

export function JoinView({ token, orgName, api, onTokenReady, onJoined }: JoinViewProps) {
  const claims = decodeInvite(token);
  const [name, setName] = useState(claims?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [error, setError] = useState<ApiError | null>(claims ? null : "invalid_invite");
  const [session, setSession] = useState<JoinSession | null>(null);

  async function join() {
    setBusy(true);
    setError(null);
    const result = await api.join(token, name.trim());
    setBusy(false);
    if (result.ok) {
      onTokenReady?.(api.getToken());
      setSession(result.data);
    } else {
      setError(result.error);
    }
  }

  async function finish() {
    if (!session || finishing) {
      return;
    }
    setFinishing(true);
    try {
      await onJoined(session);
    } finally {
      setFinishing(false);
    }
  }

  if (session) {
    const joinedTeams = session.teams && session.teams.length > 0 ? session.teams : [session.team];
    return (
      <div className="min-h-screen bg-[var(--bg)] px-6 py-12">
        <div className="mx-auto w-full max-w-[680px]">
          <div className="flex items-baseline justify-between gap-4">
            <div>
              <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-[var(--ink)]">
                Set up your connectors
              </h1>
              <p className="mt-1.5 text-[13.5px] text-[var(--muted)]">
                Welcome, {session.name}. Connect your personal inbox/calendar or contribute tools to
                the <span className="text-[var(--ink)]">{session.team}</span> team. Everything here
                is optional.
              </p>
            </div>
            <span className="tabular-nums shrink-0 text-[12px] text-[var(--muted)]">
              Step 2 of 2
            </span>
          </div>

          <div className="mt-6 border-t border-[var(--border)]">
            <ConnectorsAndMcpPanel
              api={api}
              offline={false}
              activeUserId={session.userId}
              activeUserName={session.name}
              activeUserRole={session.role}
              availableTeams={joinedTeams}
              defaultScope="personal"
              hideOrgScope={session.role !== "admin"}
              hideMcp
            />
          </div>

          <div className="mt-8 flex items-center justify-end gap-2 border-t border-[var(--border)] pt-5">
            <Button variant="ghost" disabled={finishing} onClick={() => void finish()}>
              Skip for now
            </Button>
            <Button variant="primary" disabled={finishing} onClick={() => void finish()}>
              {finishing ? "Opening workspace…" : "Continue to workspace"}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen items-start justify-center bg-[var(--bg)] px-6 pt-[14vh]">
      <div className="w-full max-w-[440px]">
        <div className="flex items-baseline justify-between gap-4">
          <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-[var(--ink)]">
            Join {orgName}
          </h1>
          <span className="tabular-nums text-[12px] text-[var(--muted)]">Step 1 of 2</span>
        </div>
        {claims ? (
          <p className="tabular-nums mt-1.5 text-[13.5px] text-[var(--muted)]">
            Invited as <span className="text-[var(--ink)]">{ROLE_LABEL[claims.role]}</span> on the{" "}
            <span className="text-[var(--ink)]">{claims.team}</span> team. Expires{" "}
            {new Date(claims.expMs).toLocaleString()}.
          </p>
        ) : null}
        <form
          className="mt-6 border-t border-[var(--border)] pt-6"
          onSubmit={(e) => {
            e.preventDefault();
            void join();
          }}
        >
          <label className="block">
            <span className="text-[12.5px] text-[var(--muted)]">Your name</span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={!claims || busy}
              placeholder="Jane Doe"
              className="mt-1.5 h-9 w-full rounded-[8px] border border-[var(--border)] px-3 text-[14px] outline-none transition-[border-color] duration-150 focus:border-[var(--accent)]"
            />
          </label>
          {error ? (
            <p role="alert" className="mt-3 text-[13px] text-[var(--danger)]">
              {joinErrorCopy(error)}
            </p>
          ) : null}
          <Button
            variant="primary"
            type="submit"
            disabled={!claims || !name.trim() || busy}
            className="mt-4 w-full justify-center"
          >
            {busy ? "Joining…" : "Join workspace"}
          </Button>
        </form>
      </div>
    </div>
  );
}
