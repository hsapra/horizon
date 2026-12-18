import { useCallback, useEffect, useState } from "react";
import type {
  ControlPlane,
  Doctor,
  ModelProvider,
  OrgModelStatus,
  SandboxProviderManifest,
} from "../../api/controlPlane";
import { type Connection, FALLBACK_PROVIDERS, modelRows } from "../onboarding/setupFlow";

export function useHostInfo(api: ControlPlane, connection: Connection, authenticated = true) {
  const [doctor, setDoctor] = useState<Doctor | null>(null);
  const [modelStatus, setModelStatus] = useState<OrgModelStatus | null>(null);
  const [providers, setProviders] =
    useState<readonly SandboxProviderManifest[]>(FALLBACK_PROVIDERS);
  const [verified, setVerified] = useState<ReadonlySet<ModelProvider>>(new Set());
  const live = connection === "live";

  const loadDoctor = useCallback(
    (forceRefresh = false) => {
      if (live) {
        void api.getDoctor(forceRefresh).then((r) => r.ok && setDoctor(r.data));
      }
    },
    [api, live],
  );

  const loadModelStatus = useCallback(() => {
    if (live && authenticated) {
      void api.getModelStatus().then((r) => r.ok && setModelStatus(r.data));
    }
  }, [api, live, authenticated]);

  const refresh = useCallback(() => {
    loadDoctor(false);
    loadModelStatus();
  }, [loadDoctor, loadModelStatus]);

  const recheck = useCallback(() => {
    loadDoctor(true);
    loadModelStatus();
  }, [loadDoctor, loadModelStatus]);

  const setOrgModel = useCallback((orgModel: OrgModelStatus["orgModel"]) => {
    setModelStatus((prev) =>
      prev
        ? { ...prev, orgModel }
        : {
            orgModel,
            savedApiKeys: { anthropic: false, openai: false, gemini: false, openrouter: false },
          },
    );
  }, []);

  const verify = useCallback(
    (provider: ModelProvider) => {
      setVerified((prev) => new Set(prev).add(provider));
      loadModelStatus();
    },
    [loadModelStatus],
  );

  useEffect(() => {
    if (live) {
      loadDoctor(false);
      void api.listSandboxProviders().then((r) => r.ok && setProviders(r.data.providers));
    }
  }, [api, live, loadDoctor]);

  useEffect(() => {
    loadModelStatus();
  }, [loadModelStatus]);

  return {
    doctor,
    modelStatus,
    providers,
    refresh,
    recheck,
    setOrgModel,
    rows: modelRows(doctor, connection, verified),
    verify,
  };
}

export type HostInfo = ReturnType<typeof useHostInfo>;
