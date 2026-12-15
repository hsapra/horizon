import type { IncomingMessage, ServerResponse } from "node:http";
import type { OrgConnectorId } from "@horizon/proxy";
import { type RouteContext, readJson, requireRole, sendJson } from "./context.js";

function authorizeOAuthScope(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  scope: "service" | "personal",
  requestedUserId: unknown,
): { readonly ok: true; readonly userId?: string } | { readonly ok: false } {
  if (scope === "personal") {
    const caller = requireRole(ctx, req, res, ["admin", "builder", "member"]);
    if (!caller) {
      return { ok: false };
    }
    const resolved = ctx.resolveCaller(req);
    const fallbackUserId =
      typeof requestedUserId === "string" && requestedUserId.trim()
        ? requestedUserId.trim()
        : undefined;
    const userId = ctx.requireAuth || resolved ? caller.userId : fallbackUserId;
    return userId ? { ok: true, userId } : { ok: true };
  }
  const caller = requireRole(ctx, req, res, ["admin"]);
  if (!caller) {
    return { ok: false };
  }
  return { ok: true };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderCallbackPage(input: {
  readonly ok: boolean;
  readonly providerId: string;
  readonly account?: string;
  readonly error?: string;
}): string {
  const payloadJson = JSON.stringify({
    type: "horizon-oauth-complete",
    providerId: input.providerId,
    ok: input.ok,
    ...(input.account ? { account: input.account } : {}),
    ...(input.error ? { error: input.error } : {}),
  });
  const title = input.ok ? "Connected to Horizon" : "Connection failed";
  const detail = input.ok
    ? input.account
      ? `Connected as ${input.account}. You can close this window.`
      : "Connected successfully. You can close this window."
    : (input.error ?? "OAuth authorization did not complete.");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; padding: 48px 24px; color: #18181b; background: #fff; }
    .box { max-width: 440px; margin: 0 auto; border: 1px solid #e4e4e7; border-radius: 12px; padding: 24px; }
    h1 { font-size: 16px; font-weight: 600; margin: 0 0 8px; }
    p { font-size: 13.5px; color: #52525b; margin: 0 0 16px; line-height: 1.5; }
    a { color: #18181b; font-size: 13px; }
  </style>
</head>
<body>
  <div class="box">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(detail)}</p>
    <a href="/">Return to Horizon Workbench</a>
  </div>
  <script>
    try {
      if (window.opener) {
        window.opener.postMessage(${payloadJson}, "*");
        setTimeout(function () { window.close(); }, 600);
      }
    } catch {}
  </script>
</body>
</html>`;
}

/**
 * Public OAuth browser callback route (invoked directly by Google / OAuth provider redirect).
 * Validates single-use CSRF state + PKCE verifier before persisting encrypted tokens.
 */
export async function handlePublicOAuthRoutes(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
  url: URL,
): Promise<boolean> {
  const cbMatch = /^\/api\/oauth\/([^/]+)\/callback$/.exec(path);
  if (method === "GET" && cbMatch?.[1]) {
    const providerId = decodeURIComponent(cbMatch[1]);
    const code = url.searchParams.get("code") ?? undefined;
    const state = url.searchParams.get("state") ?? undefined;
    const error = url.searchParams.get("error") ?? undefined;
    const result = await ctx.oauthManager.handleCallback(providerId, {
      ...(code ? { code } : {}),
      ...(state ? { state } : {}),
      ...(error ? { error } : {}),
    });

    if (result.ok && result.connectorIds && result.connectorIds.length > 0) {
      if (result.scope !== "personal" && result.account) {
        for (const connectorId of result.connectorIds) {
          ctx.setConnectorAccount(connectorId, result.account);
        }
        ctx.persist();
      }
      const isPersonal = result.scope === "personal" && Boolean(result.userId);
      await ctx.bus.publish({
        topic: "connector.oauth.connected",
        sourcePrincipal:
          result.scope === "personal" ? `user/${result.userId ?? "member"}` : "user/admin",
        targetScope: isPersonal ? `personal/${result.userId}` : "org",
        payload: {
          providerId: result.providerId,
          connectorIds: result.connectorIds,
          scope: result.scope ?? "service",
          ...(isPersonal ? { ownerUserId: result.userId } : {}),
          ...(result.account ? { account: result.account } : {}),
        },
      });
      if (result.scope !== "personal") {
        for (const connectorId of result.connectorIds) {
          ctx.wikiLibrarian.enqueueConnectorSync(connectorId);
        }
      }
    }

    const html = renderCallbackPage({
      ok: result.ok,
      providerId,
      ...(result.account ? { account: result.account } : {}),
      ...(result.error ? { error: result.error } : {}),
    });
    res.writeHead(result.ok ? 200 : 400, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
    return true;
  }

  if (method === "GET" && path === "/api/oauth/providers") {
    const scope = url.searchParams.get("scope") === "personal" ? "personal" : "service";
    let userId: string | undefined;
    if (scope === "personal") {
      const caller = requireRole(ctx, req, res, ["admin", "builder", "member"]);
      if (!caller) {
        return true;
      }
      const resolved = ctx.resolveCaller(req);
      userId =
        ctx.requireAuth || resolved ? caller.userId : (url.searchParams.get("userId") ?? undefined);
    }
    sendJson(res, 200, {
      providers: ctx.oauthManager.listProviders(scope, userId),
      gmailPoller: ctx.gmailPoller.status(),
    });
    return true;
  }

  return false;
}

/**
 * Authenticated OAuth configuration, authorization-start, and disconnect routes.
 */
export async function handleMutatingOAuthRoutes(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
): Promise<boolean> {
  if (method === "POST" && path === "/api/oauth/config") {
    if (!requireRole(ctx, req, res, ["admin"])) {
      return true;
    }
    const body = await readJson(req);
    const providerId = typeof body.providerId === "string" ? body.providerId.trim() : "";
    const clientId = typeof body.clientId === "string" ? body.clientId : "";
    const clientSecret = typeof body.clientSecret === "string" ? body.clientSecret : "";
    try {
      ctx.oauthManager.saveClientCredentials(providerId, clientId, clientSecret);
      sendJson(res, 200, {
        ok: true,
        provider: ctx.oauthManager.listProviders().find((p) => p.id === providerId),
      });
    } catch (err) {
      sendJson(res, 400, {
        error: "invalid_oauth_config",
        message: err instanceof Error ? err.message : "Invalid OAuth client configuration",
      });
    }
    return true;
  }

  if (method === "POST" && path === "/api/oauth/start") {
    const body = await readJson(req);
    const providerId = typeof body.providerId === "string" ? body.providerId.trim() : "";
    const scope = body.scope === "personal" ? "personal" : "service";
    const authz = authorizeOAuthScope(ctx, req, res, scope, body.userId);
    if (!authz.ok) {
      return true;
    }
    const userId = authz.userId;
    const services = Array.isArray(body.services)
      ? body.services.filter(
          (s): s is OrgConnectorId => typeof s === "string" && s.trim().length > 0,
        )
      : undefined;
    const label =
      typeof body.label === "string" && body.label.trim() ? body.label.trim() : undefined;
    try {
      const started = ctx.oauthManager.startAuthorization(providerId, {
        scope,
        ...(userId ? { userId } : {}),
        ...(label ? { label } : {}),
        ...(services && services.length > 0 ? { services } : {}),
      });
      sendJson(res, 200, { ok: true, ...started });
    } catch (err) {
      sendJson(res, 400, {
        error: "oauth_start_failed",
        message: err instanceof Error ? err.message : "Could not start OAuth flow",
      });
    }
    return true;
  }

  const defMatch = /^\/api\/oauth\/([^/]+)\/default$/.exec(path);
  if (method === "POST" && defMatch?.[1]) {
    const providerId = decodeURIComponent(defMatch[1]);
    const body = await readJson(req);
    const accountId = typeof body.accountId === "string" ? body.accountId.trim() : "";
    const scope = body.scope === "personal" ? "personal" : "service";
    const authz = authorizeOAuthScope(ctx, req, res, scope, body.userId);
    if (!authz.ok) {
      return true;
    }
    const userId = authz.userId;
    const updated = Boolean(
      accountId && ctx.oauthManager.setDefaultAccount(providerId, accountId, scope, userId),
    );
    if (!updated) {
      sendJson(res, 404, { error: "account_not_found" });
      return true;
    }
    if (scope !== "personal") {
      const prov = ctx.oauthManager.listProviders("service").find((p) => p.id === providerId);
      for (const svc of prov?.connectedConnectors ?? []) {
        ctx.setConnectorAccount(svc, prov?.account);
      }
      ctx.persist();
    }
    sendJson(res, 200, {
      ok: true,
      provider: ctx.oauthManager.listProviders(scope, userId).find((p) => p.id === providerId),
    });
    return true;
  }

  const acctPatchMatch = /^\/api\/oauth\/([^/]+)\/account$/.exec(path);
  if (method === "PATCH" && acctPatchMatch?.[1]) {
    const providerId = decodeURIComponent(acctPatchMatch[1]);
    const body = await readJson(req);
    const accountId = typeof body.accountId === "string" ? body.accountId.trim() : "";
    const label = typeof body.label === "string" ? body.label : "";
    const scope = body.scope === "personal" ? "personal" : "service";
    const authz = authorizeOAuthScope(ctx, req, res, scope, body.userId);
    if (!authz.ok) {
      return true;
    }
    const userId = authz.userId;
    const updated = Boolean(
      accountId && ctx.oauthManager.updateAccountLabel(providerId, accountId, label, scope, userId),
    );
    if (!updated) {
      sendJson(res, 404, { error: "account_not_found" });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      provider: ctx.oauthManager.listProviders(scope, userId).find((p) => p.id === providerId),
    });
    return true;
  }

  const discMatch = /^\/api\/oauth\/([^/]+)\/disconnect$/.exec(path);
  if (method === "POST" && discMatch?.[1]) {
    const providerId = decodeURIComponent(discMatch[1]);
    const body = await readJson(req);
    const scope = body.scope === "personal" ? "personal" : "service";
    const authz = authorizeOAuthScope(ctx, req, res, scope, body.userId);
    if (!authz.ok) {
      return true;
    }
    const userId = authz.userId;
    const accountId =
      typeof body.accountId === "string" && body.accountId.trim()
        ? body.accountId.trim()
        : undefined;
    const removed = ctx.oauthManager.disconnect(providerId, scope, userId, accountId);
    if (scope !== "personal") {
      const prov = ctx.oauthManager.listProviders("service").find((p) => p.id === providerId);
      for (const connectorId of removed) {
        const stillConnected = prov?.connectedConnectors.includes(connectorId);
        ctx.setConnectorAccount(connectorId, stillConnected ? prov?.account : undefined);
      }
      ctx.persist();
    }
    sendJson(res, 200, {
      ok: true,
      disconnected: removed.length > 0,
      removed,
      provider: ctx.oauthManager.listProviders(scope, userId).find((p) => p.id === providerId),
    });
    return true;
  }

  if (method === "POST" && path === "/api/oauth/gmail/poll") {
    if (!requireRole(ctx, req, res, ["admin", "builder", "member"])) {
      return true;
    }
    const result = await ctx.gmailPoller.pollOnce();
    sendJson(res, 200, { ok: true, ...result, poller: ctx.gmailPoller.status() });
    return true;
  }

  return false;
}
