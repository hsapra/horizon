import { useCallback, useEffect, useState } from "react";
import type {
  ControlPlane,
  Doctor,
  ModelProvider,
  SandboxProviderManifest,
} from "../../api/controlPlane";
import { type Connection, FALLBACK_PROVIDERS, modelRows } from "../onboarding/setupFlow";

export function useHostInfo(api: ControlPlane, connection: Connection, canFetchProviders = true) {
  const [doctor, setDoctor] = useState<Doctor | null>(null);
  const [providers, setProviders] =
    useState<readonly SandboxProviderManifest[]>(FALLBACK_PROVIDERS);
  const [verified, setVerified] = useState<ReadonlySet<ModelProvider>>(new Set());
  const live = connection === "live";

  const recheck = useCallback(() => {
    if (live) {
      void api.getDoctor().then((r) => r.ok && setDoctor(r.data));
    }
  }, [api, live]);

  useEffect(() => {
    recheck();
  }, [recheck]);

  useEffect(() => {
    if (live && canFetchProviders) {
      void api.listSandboxProviders().then((r) => r.ok && setProviders(r.data.providers));
    }
  }, [api, live, canFetchProviders]);

  return {
    doctor,
    providers,
    recheck,
    rows: modelRows(doctor, connection, verified),
    verify: (provider: ModelProvider) => setVerified((prev) => new Set(prev).add(provider)),
  };
}
