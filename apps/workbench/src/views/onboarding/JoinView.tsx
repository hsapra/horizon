import { useState } from "react";
import type { ApiError, ControlPlane, JoinSession } from "../../api/controlPlane";
import { Button } from "../../components/Button";
import { Switch } from "../../components/Switch";
import { ROLE_LABEL, decodeInvite, joinErrorCopy } from "./setupFlow";

const PERSONAL_TOOLS = ["Gmail", "Google Calendar"];

interface JoinViewProps {
  readonly token: string;
  readonly orgName: string;
  readonly api: ControlPlane;
  readonly onJoined: (session: JoinSession, personalTools: readonly string[]) => void;
}

export function JoinView({ token, orgName, api, onJoined }: JoinViewProps) {
  const claims = decodeInvite(token);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(claims ? null : "invalid_invite");
  const [session, setSession] = useState<JoinSession | null>(null);
  const [tools, setTools] = useState<readonly string[]>([]);

  async function join() {
    setBusy(true);
    const result = await api.join(token, name);
    setBusy(false);
    if (result.ok) {
      setSession(result.data);
    } else {
      setError(result.error);
    }
  }

  return (
    <div className="flex min-h-screen items-start justify-center bg-[var(--bg)] px-6 pt-[14vh]">
      <div className="w-full max-w-[440px]">
        {session ? (
          <>
            <h1 className="text-[22px] font-semibold tracking-[-0.02em]">Personal connectors</h1>
            <p className="mt-1.5 text-[13.5px] text-[var(--muted)]">
              Private to your sub-session — never shared with org crews unless you approve
              promotion.
            </p>
            <ul className="mt-6 divide-y divide-[var(--border)] border-y border-[var(--border)]">
              {PERSONAL_TOOLS.map((tool) => (
                <li
                  key={tool}
                  className="flex items-center justify-between py-3 text-[13.5px] text-[var(--ink)]"
                >
                  {tool}
                  <Switch
                    checked={tools.includes(tool)}
                    label={tool}
                    onChange={() =>
                      setTools(
                        tools.includes(tool) ? tools.filter((t) => t !== tool) : [...tools, tool],
                      )
                    }
                  />
                </li>
              ))}
            </ul>
            <div className="mt-6 flex justify-end gap-2">
              <Button variant="ghost" onClick={() => onJoined(session, [])}>
                Skip
              </Button>
              <Button variant="primary" onClick={() => onJoined(session, tools)}>
                Continue
              </Button>
            </div>
          </>
        ) : (
          <>
            <h1 className="text-[22px] font-semibold tracking-[-0.02em]">Join {orgName}</h1>
            {claims ? (
              <p className="tabular-nums mt-1.5 text-[13.5px] text-[var(--muted)]">
                You're invited as {ROLE_LABEL[claims.role]} on the {claims.team} team. Link expires{" "}
                {new Date(claims.expMs).toLocaleString()}.
              </p>
            ) : null}
            <div className="mt-6 grid grid-cols-2 gap-2">
              <Button
                disabled
                className="justify-center"
                title="Available once an admin connects Slack"
              >
                Sign in with Slack
              </Button>
              <Button
                disabled
                className="justify-center"
                title="Available once an admin connects Microsoft Teams"
              >
                Sign in with Teams
              </Button>
            </div>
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
                  disabled={!claims}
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
          </>
        )}
      </div>
    </div>
  );
}
