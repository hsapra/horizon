import type { Crew, SandboxPool, SandboxProvider } from "@horizon/core";
import { GripVertical } from "lucide-react";
import { useState } from "react";
import type { ControlPlane, SandboxProviderManifest } from "../../api/controlPlane";
import { ProviderLogo, type ProviderLogoId } from "../../components/ProviderLogo";
import { StatusDot } from "../../components/StatusDot";
import { crewsInPool } from "../onboarding/setupFlow";
import { CheckLine, useCheck } from "../shared/CheckLine";
import { ConfigFields } from "../shared/ConfigFields";
import { RowButton } from "../shared/Rows";
import { SandboxPickerPanel } from "../shared/SandboxPickerPanel";

const POOL_MARK: Record<SandboxProvider, ProviderLogoId> = {
  "mac-mini-local": "local-container",
  e2b: "e2b",
  modal: "modal",
  daytona: "daytona",
  "http-microvm": "http-microvm",
  "horizond-remote": "remote-runner",
};

function resolvePoolProviderId(pool: SandboxPool): string {
  if (pool.providerId) {
    return pool.providerId;
  }
  if (pool.provider === "horizond-remote") {
    return "remote-runner";
  }
  if (pool.provider === "mac-mini-local") {
    return "local-container";
  }
  return pool.provider;
}

interface PoolBoardProps {
  readonly crews: readonly Crew[];
  readonly pools: readonly SandboxPool[];
  readonly defaultPoolId: string;
  readonly providers: readonly SandboxProviderManifest[];
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly controlPlaneUrl: string;
  readonly onAssign: (crewId: string, poolId: string) => void;
  readonly onSetDefault: (poolId: string) => void;
  readonly onPoolAdded: (pool: SandboxPool) => void;
}

export function PoolBoard({
  crews,
  pools,
  defaultPoolId,
  providers,
  api,
  offline,
  controlPlaneUrl,
  onAssign,
  onSetDefault,
  onPoolAdded,
}: PoolBoardProps) {
  const [dragCrewId, setDragCrewId] = useState<string | null>(null);
  const [overPoolId, setOverPoolId] = useState<string | null>(null);
  const [editingPoolId, setEditingPoolId] = useState<string | null>(null);

  return (
    <div className="space-y-10">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {pools.map((pool) => {
          const members = crewsInPool(crews, pool.id);
          const isOver = overPoolId === pool.id && dragCrewId !== null;
          return (
            <section
              key={pool.id}
              aria-label={pool.name}
              onDragOver={(e) => {
                e.preventDefault();
                setOverPoolId(pool.id);
              }}
              onDragLeave={() => setOverPoolId((id) => (id === pool.id ? null : id))}
              onDrop={(e) => {
                e.preventDefault();
                const crewId = e.dataTransfer.getData("text/plain");
                if (crewId) {
                  onAssign(crewId, pool.id);
                }
                setDragCrewId(null);
                setOverPoolId(null);
              }}
              className={`rounded-[12px] border p-5 transition-[border-color,background-color] duration-150 ${
                isOver
                  ? "border-[var(--ink)] bg-[var(--surface-subtle)]"
                  : "border-[var(--border)] bg-[var(--surface-panel-strong)]"
              }`}
            >
              <PoolHeader
                pool={pool}
                used={members.length}
                isDefault={pool.id === defaultPoolId}
                configurable={Boolean(
                  providers.find((p) => p.id === resolvePoolProviderId(pool))?.configFields.length,
                )}
                editing={editingPoolId === pool.id}
                onToggleEdit={() => setEditingPoolId((cur) => (cur === pool.id ? null : pool.id))}
                onSetDefault={() => onSetDefault(pool.id)}
              />
              {editingPoolId === pool.id ? (
                <PoolConfigEditor
                  pool={pool}
                  provider={providers.find((p) => p.id === resolvePoolProviderId(pool))}
                  api={api}
                  offline={offline}
                  onSaved={(updated) => {
                    onPoolAdded(updated);
                    setEditingPoolId(null);
                  }}
                />
              ) : null}
              <ul className="mt-4 min-h-[44px] divide-y divide-[var(--border)] border-t border-[var(--border)]">
                {members.map((crew) => (
                  <li
                    key={crew.id}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData("text/plain", crew.id);
                      e.dataTransfer.effectAllowed = "move";
                      setDragCrewId(crew.id);
                    }}
                    onDragEnd={() => {
                      setDragCrewId(null);
                      setOverPoolId(null);
                    }}
                    className={`flex h-10 cursor-grab items-center gap-2 bg-[var(--bg)] pr-0.5 active:cursor-grabbing ${
                      dragCrewId === crew.id ? "opacity-40" : ""
                    }`}
                  >
                    <GripVertical aria-hidden="true" className="h-3.5 w-3.5 text-[var(--faint)]" />
                    <span className="min-w-0 flex-1 truncate text-[13px] text-[var(--ink)]">
                      {crew.name}
                    </span>
                    <label className="sr-only" htmlFor={`pool-${crew.id}`}>
                      Move {crew.name} to pool
                    </label>
                    <select
                      id={`pool-${crew.id}`}
                      value=""
                      onChange={(e) => onAssign(crew.id, e.target.value)}
                      className="h-7 cursor-pointer rounded-[6px] bg-transparent px-1.5 text-[12px] text-[var(--muted)] outline-none hover:bg-[var(--surface-hover)] focus-visible:bg-[var(--surface-hover)]"
                    >
                      <option value="" disabled>
                        Move to
                      </option>
                      {pools
                        .filter((p) => p.id !== pool.id)
                        .map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                    </select>
                  </li>
                ))}
                {members.length === 0 ? (
                  <li className="flex h-10 items-center text-[12.5px] text-[var(--muted)]">
                    {crews.length === 0 ? "No crews yet" : "Drop a crew here"}
                  </li>
                ) : null}
              </ul>
            </section>
          );
        })}
      </div>

      <div className="border-t border-[var(--border)]">
        <SandboxPickerPanel
          title="Add a pool"
          providers={providers}
          api={api}
          offline={offline}
          controlPlaneUrl={controlPlaneUrl}
          onPoolAdded={onPoolAdded}
        />
      </div>
    </div>
  );
}

function PoolHeader({
  pool,
  used,
  isDefault,
  configurable,
  editing,
  onToggleEdit,
  onSetDefault,
}: {
  readonly pool: SandboxPool;
  readonly used: number;
  readonly isDefault: boolean;
  readonly configurable: boolean;
  readonly editing: boolean;
  readonly onToggleEdit: () => void;
  readonly onSetDefault: () => void;
}) {
  const percent = Math.min(100, Math.round((used / Math.max(1, pool.capacityMax)) * 100));
  return (
    <div>
      <div className="flex items-center justify-between gap-3">
        <h3 className="flex min-w-0 items-center gap-2 text-[14px] font-medium text-[var(--ink)]">
          <ProviderLogo id={POOL_MARK[pool.provider]} selected={isDefault} />
          <span className="truncate">{pool.name}</span>
          {isDefault ? (
            <span className="shrink-0 text-[12px] font-normal text-[var(--muted)]">
              · org default
            </span>
          ) : null}
        </h3>
        <span className="inline-flex shrink-0 items-center gap-1.5 text-[12px] text-[var(--ink-secondary)]">
          <StatusDot tone={pool.status === "online" ? "live" : "idle"} />
          {pool.status === "online" ? "Online" : "Standby"}
        </span>
      </div>
      <p className="mt-1 text-[12.5px] text-[var(--muted)]">
        {pool.isolation} · {pool.location}
      </p>
      <div className="tabular-nums mt-3 flex items-center gap-3 text-[12px] text-[var(--muted)]">
        <span className="h-1 min-w-8 flex-1 rounded-full bg-[var(--surface-hover)]">
          <span
            className="block h-1 rounded-full bg-[var(--ink-secondary)] transition-[width] duration-200"
            style={{ width: `${percent}%` }}
          />
        </span>
        <span>
          {used}/{pool.capacityMax} slots
        </span>
        <span>{pool.latencyLabel}</span>
        {configurable ? (
          <button
            type="button"
            onClick={onToggleEdit}
            className="shrink-0 text-[var(--ink)] hover:underline"
          >
            {editing ? "Close" : "Configure"}
          </button>
        ) : null}
        {isDefault ? null : (
          <button
            type="button"
            onClick={onSetDefault}
            className="shrink-0 text-[var(--ink)] hover:underline"
          >
            Set as org default
          </button>
        )}
      </div>
    </div>
  );
}

function PoolConfigEditor({
  pool,
  provider,
  api,
  offline,
  onSaved,
}: {
  readonly pool: SandboxPool;
  readonly provider?: SandboxProviderManifest;
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly onSaved: (pool: SandboxPool) => void;
}) {
  const [loaded, setLoaded] = useState(false);
  const [name, setName] = useState(pool.name);
  const [values, setValues] = useState<Record<string, string>>({});
  const [savedSecrets, setSavedSecrets] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [check, runCheck] = useCheck(offline);

  if (!loaded && !offline) {
    setLoaded(true);
    void api.getSandboxPoolConfig(pool.id).then((res) => {
      if (res.ok) {
        setValues(res.data.config);
        setSavedSecrets(res.data.savedSecrets);
      }
    });
  }

  if (!provider) {
    return null;
  }

  const fieldsWithHints = provider.configFields.map((f) =>
    f.type === "secret" && savedSecrets[f.key]
      ? { ...f, placeholder: "Saved in vault (leave blank to keep)" }
      : f,
  );

  async function save() {
    if (!provider) {
      return;
    }
    setSaving(true);
    setError(null);
    const res = await api.updateSandboxPool(pool.id, {
      name: name.trim() || pool.name,
      config: values,
    });
    setSaving(false);
    if (res.ok) {
      onSaved(res.data.pool);
    } else {
      setError(res.message ?? "Couldn't save pool settings.");
    }
  }

  return (
    <div className="mt-4 space-y-3 border-t border-[var(--border)] pt-4">
      <div>
        <label
          htmlFor={`edit-pool-name-${pool.id}`}
          className="block text-[12px] text-[var(--muted)]"
        >
          Pool name
        </label>
        <input
          id={`edit-pool-name-${pool.id}`}
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="mt-1 h-8 w-full rounded-[6px] border border-[var(--border)] bg-[var(--bg)] px-2.5 text-[13px] text-[var(--ink)] outline-none focus:border-[var(--accent)]"
        />
      </div>
      <ConfigFields fields={fieldsWithHints} values={values} onChange={setValues} />
      <div className="flex flex-wrap items-center gap-2">
        <RowButton
          disabled={offline || check.kind === "running"}
          onClick={() => runCheck(() => api.testSandboxProvider(provider.id, values, pool.id))}
        >
          Test connection
        </RowButton>
        <RowButton disabled={offline || saving} onClick={() => void save()}>
          {saving ? "Saving…" : "Save changes"}
        </RowButton>
        <CheckLine check={check} />
      </div>
      {error ? <p className="text-[12.5px] text-[var(--danger)]">{error}</p> : null}
    </div>
  );
}
