import type { CrewDevEnvironment, DevServiceSpec } from "@horizon/core";
import { Plus, X } from "lucide-react";
import { useState } from "react";
import { Button } from "../../components/Button";

interface DevServiceDraft {
  readonly rowKey: string;
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly port: string;
  readonly healthUrl: string;
  readonly cwd: string;
}

interface DevEnvironmentEditorProps {
  readonly value?: CrewDevEnvironment;
  readonly onSave: (next: CrewDevEnvironment) => void;
}

let serviceDraftSeq = 0;

function nextRowKey(): string {
  serviceDraftSeq += 1;
  return `svc-row-${serviceDraftSeq}`;
}

function toDrafts(services?: readonly DevServiceSpec[]): DevServiceDraft[] {
  return (services ?? []).map((s) => ({
    rowKey: nextRowKey(),
    id: s.id,
    name: s.name,
    command: s.command,
    port: s.port !== undefined ? String(s.port) : "",
    healthUrl: s.healthUrl ?? "",
    cwd: s.cwd ?? "",
  }));
}

function slugifyId(name: string, index: number): string {
  const clean = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  return clean || `service-${index + 1}`;
}

export function DevEnvironmentEditor({ value, onSave }: DevEnvironmentEditorProps) {
  const [repoDir, setRepoDir] = useState(value?.repoDir ?? "");
  const [setupCommand, setSetupCommand] = useState(value?.setupCommand ?? "");
  const [seedCommand, setSeedCommand] = useState(value?.seedCommand ?? "");
  const [testCommand, setTestCommand] = useState(value?.testCommand ?? "");
  const [previewCommand, setPreviewCommand] = useState(value?.previewCommand ?? "");
  const [previewUrlPattern, setPreviewUrlPattern] = useState(value?.previewUrlPattern ?? "");
  const [services, setServices] = useState<DevServiceDraft[]>(() => toDrafts(value?.services));

  function updateService(index: number, patch: Partial<DevServiceDraft>) {
    setServices((prev) => prev.map((row, idx) => (idx === index ? { ...row, ...patch } : row)));
  }

  function addService() {
    setServices((prev) => [
      ...prev,
      { rowKey: nextRowKey(), id: "", name: "", command: "", port: "", healthUrl: "", cwd: "" },
    ]);
  }

  function removeService(index: number) {
    setServices((prev) => prev.filter((_, idx) => idx !== index));
  }

  function handleSave(e: React.FormEvent) {
    e.preventDefault();
    const cleanedServices: DevServiceSpec[] = services
      .map((row, idx): DevServiceSpec | null => {
        const command = row.command.trim();
        if (!command) {
          return null;
        }
        const name = row.name.trim() || row.id.trim() || `Service ${idx + 1}`;
        const id = slugifyId(row.id.trim() || name, idx);
        const portNum = Number(row.port.trim());
        const port =
          row.port.trim() && Number.isInteger(portNum) && portNum > 0 && portNum <= 65535
            ? portNum
            : undefined;
        const healthUrl = row.healthUrl.trim() || undefined;
        const cwd = row.cwd.trim() || undefined;
        return {
          id,
          name,
          command,
          ...(cwd ? { cwd } : {}),
          ...(port !== undefined ? { port } : {}),
          ...(healthUrl ? { healthUrl } : {}),
        };
      })
      .filter((s): s is DevServiceSpec => s !== null);

    const next: CrewDevEnvironment = {
      ...(repoDir.trim() ? { repoDir: repoDir.trim() } : {}),
      ...(setupCommand.trim() ? { setupCommand: setupCommand.trim() } : {}),
      ...(seedCommand.trim() ? { seedCommand: seedCommand.trim() } : {}),
      ...(testCommand.trim() ? { testCommand: testCommand.trim() } : {}),
      ...(previewCommand.trim() ? { previewCommand: previewCommand.trim() } : {}),
      ...(previewUrlPattern.trim() ? { previewUrlPattern: previewUrlPattern.trim() } : {}),
      ...(cleanedServices.length > 0 ? { services: cleanedServices } : {}),
    };
    onSave(next);
  }

  const inputClass =
    "font-mono-code mt-1 h-8 w-full rounded-[6px] border border-[var(--border)] bg-[var(--bg)] px-2.5 text-[12px] text-[var(--ink)] outline-none transition-[border-color] duration-150 focus:border-[var(--accent)]";

  return (
    <details className="border-t border-[var(--border)] pt-4">
      <summary className="cursor-pointer text-[13px] font-medium text-[var(--ink)]">
        Dev environment
      </summary>
      <p className="mt-1 text-[12.5px] text-[var(--muted)]">
        Bootstrap commands, persistent background services, and PR preview settings. Overrides{" "}
        <code className="font-mono-code text-[12px]">.horizon/dev-env.json</code> in the repo.
      </p>
      <form className="mt-4 space-y-3.5" onSubmit={handleSave}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="text-[12.5px] text-[var(--muted)]">Repo directory</span>
            <input
              type="text"
              value={repoDir}
              onChange={(e) => setRepoDir(e.target.value)}
              placeholder="repos/app"
              className={inputClass}
            />
          </label>
          <label className="block">
            <span className="text-[12.5px] text-[var(--muted)]">Setup command</span>
            <input
              type="text"
              value={setupCommand}
              onChange={(e) => setSetupCommand(e.target.value)}
              placeholder="pnpm install && uv sync"
              className={inputClass}
            />
          </label>
          <label className="block">
            <span className="text-[12.5px] text-[var(--muted)]">Seed data command</span>
            <input
              type="text"
              value={seedCommand}
              onChange={(e) => setSeedCommand(e.target.value)}
              placeholder="pnpm run db:seed"
              className={inputClass}
            />
          </label>
          <label className="block">
            <span className="text-[12.5px] text-[var(--muted)]">Test command</span>
            <input
              type="text"
              value={testCommand}
              onChange={(e) => setTestCommand(e.target.value)}
              placeholder="pnpm test"
              className={inputClass}
            />
          </label>
          <label className="block">
            <span className="text-[12.5px] text-[var(--muted)]">PR preview command</span>
            <input
              type="text"
              value={previewCommand}
              onChange={(e) => setPreviewCommand(e.target.value)}
              placeholder="scripts/pr-preview.sh {pr}"
              className={inputClass}
            />
          </label>
          <label className="block">
            <span className="text-[12.5px] text-[var(--muted)]">Preview URL pattern</span>
            <input
              type="text"
              value={previewUrlPattern}
              onChange={(e) => setPreviewUrlPattern(e.target.value)}
              placeholder="https://pr-[0-9]+\\.preview\\.example\\.com"
              className={inputClass}
            />
          </label>
        </div>

        <div className="border-t border-[var(--border)] pt-3">
          <div className="flex items-center justify-between">
            <span className="text-[12.5px] font-medium text-[var(--ink-secondary)]">
              Background services
            </span>
            <button
              type="button"
              onClick={addService}
              className="inline-flex items-center gap-1 text-[12.5px] font-medium text-[var(--ink)] hover:underline"
            >
              <Plus aria-hidden="true" className="h-3.5 w-3.5" />
              Add service
            </button>
          </div>
          {services.length === 0 ? (
            <p className="mt-1.5 text-[12px] text-[var(--muted)]">
              None configured. Crews can still start services ad hoc or from{" "}
              <code className="font-mono-code">.horizon/dev-env.json</code>.
            </p>
          ) : (
            <ul className="mt-2 divide-y divide-[var(--border)]">
              {services.map((svc, idx) => (
                <li
                  key={svc.rowKey}
                  className="grid grid-cols-1 gap-2 py-2.5 sm:grid-cols-[120px_1fr_76px_1fr_auto] sm:items-center"
                >
                  <input
                    type="text"
                    aria-label="Service name"
                    value={svc.name}
                    onChange={(e) => updateService(idx, { name: e.target.value })}
                    placeholder="web"
                    className="h-8 rounded-[6px] border border-[var(--border)] bg-[var(--bg)] px-2 text-[12.5px] text-[var(--ink)] outline-none focus:border-[var(--accent)]"
                  />
                  <input
                    type="text"
                    aria-label="Service command"
                    value={svc.command}
                    onChange={(e) => updateService(idx, { command: e.target.value })}
                    placeholder="pnpm dev"
                    className="font-mono-code h-8 rounded-[6px] border border-[var(--border)] bg-[var(--bg)] px-2 text-[12px] text-[var(--ink)] outline-none focus:border-[var(--accent)]"
                  />
                  <input
                    type="text"
                    inputMode="numeric"
                    aria-label="Service port"
                    value={svc.port}
                    onChange={(e) => updateService(idx, { port: e.target.value })}
                    placeholder="3000"
                    className="font-mono-code tabular-nums h-8 rounded-[6px] border border-[var(--border)] bg-[var(--bg)] px-2 text-right text-[12px] text-[var(--ink)] outline-none focus:border-[var(--accent)]"
                  />
                  <input
                    type="text"
                    aria-label="Service health URL"
                    value={svc.healthUrl}
                    onChange={(e) => updateService(idx, { healthUrl: e.target.value })}
                    placeholder="http://127.0.0.1:3000/health"
                    className="font-mono-code h-8 rounded-[6px] border border-[var(--border)] bg-[var(--bg)] px-2 text-[12px] text-[var(--ink)] outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="button"
                    aria-label={`Remove service ${svc.name || idx + 1}`}
                    onClick={() => removeService(idx)}
                    className="flex h-7 w-7 items-center justify-center rounded-[6px] text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="pt-1">
          <Button type="submit" variant="secondary" className="h-8 px-3 text-[12.5px]">
            Save dev environment
          </Button>
        </div>
      </form>
    </details>
  );
}
