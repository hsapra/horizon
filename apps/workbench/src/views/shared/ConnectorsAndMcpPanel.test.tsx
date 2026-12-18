import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { type Doctor, type InviteRole, createControlPlane } from "../../api/controlPlane";
import { ConnectorsAndMcpPanel } from "./ConnectorsAndMcpPanel";

it("offers the host GitHub login exclusively to the setup admin", () => {
  const doctor: Doctor = {
    nodeVersion: "",
    nodeOk: true,
    sandbox: null,
    ollamaReachable: false,
    ollamaModels: [],
    proxyActive: true,
    clis: [],
    githubCli: { installed: true, authenticated: true, login: "host-owner" },
  };
  const render = (id: string, role: InviteRole) =>
    renderToStaticMarkup(
      <ConnectorsAndMcpPanel
        api={createControlPlane()}
        offline={false}
        activeUserId={id}
        activeUserRole={role}
        doctor={doctor}
      />,
    );
  expect(render("usr_admin", "admin")).toContain("Use gh CLI (@host-owner)");
  expect(render("usr-1", "admin")).toContain("Use gh CLI (@host-owner)");
  for (const html of [
    render("usr-1", "builder"),
    render("other", "admin"),
    render("usr_admin", "builder"),
    render("member", "member"),
  ]) {
    expect(html).not.toMatch(/Use gh CLI|host-owner/);
    expect(html).toContain("GitHub");
    expect(html).toContain(">Connect<");
  }
});
