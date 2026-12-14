import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOrgWiki } from "./wiki.js";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function tempWiki() {
  const dir = mkdtempSync(join(tmpdir(), "horizon-wiki-"));
  dirs.push(dir);
  return { dir, wiki: createOrgWiki(dir, () => "2026-12-13T22:25:00Z") };
}

describe("@horizon/wiki Markdown LLM Wiki & frontmatter RBAC", () => {
  it("writes Markdown pages with frontmatter and auto-maintains index.md and append-only log.md", () => {
    const { dir, wiki } = tempWiki();

    wiki.writePage("playbooks/renewal-discounts", {
      title: "Renewal Discounts",
      visibility: "org-shared",
      ownerCrew: "crew/account-mgmt",
      body: "Never offer more than 10% credit without Finance approval.",
      reason: "Compiled from Marcus Inbox resolution",
    });

    const page = wiki.readPage("playbooks/renewal-discounts", { teamIds: [] });
    expect(page?.title).toBe("Renewal Discounts");
    expect(page?.body).toContain("10% credit");

    const indexMd = readFileSync(join(dir, "index.md"), "utf8");
    const logMd = readFileSync(join(dir, "log.md"), "utf8");
    expect(indexMd).toContain("[[playbooks/renewal-discounts.md]]");
    expect(logMd).toContain("Compiled from Marcus Inbox resolution");
  });

  it("enforces deterministic frontmatter visibility on read and search across teams, users, and peer crews", () => {
    const { wiki } = tempWiki();

    wiki.writePage("company/icp", {
      title: "Company ICP",
      visibility: "org-shared",
      ownerCrew: "crew/revenue",
      body: "Target 250+ employee SaaS accounts with SOC2 needs.",
    });
    wiki.writePage("finance/comp-bands", {
      title: "Compensation Bands",
      visibility: "team:finance",
      ownerCrew: "crew/procurement",
      body: "Staff Engineer band is $220k-$260k SOC2 audit budget.",
    });
    wiki.writePage("personal/elena-notes", {
      title: "Elena Private Notes",
      visibility: "personal:usr-elena",
      ownerCrew: "crew/revenue",
      body: "Private SOC2 side-channel call notes for Meridian.",
    });

    // Sales user sees org-shared only (finance & Elena's personal page invisible on read AND search)
    const marcus = { userId: "usr-marcus", teamIds: ["sales"] };
    expect(wiki.readPage("finance/comp-bands", marcus)).toBeNull();
    expect(wiki.readPage("personal/elena-notes", marcus)).toBeNull();
    expect(wiki.search("SOC2", marcus).map((h) => h.path)).toEqual(["company/icp.md"]);

    // Elena sees her own personal page in her direct session...
    const elenaDirect = { userId: "usr-elena", teamIds: ["sales"] };
    expect(wiki.readPage("personal/elena-notes", elenaDirect)?.title).toBe("Elena Private Notes");

    // ...but a delegated peer crew acting on Elena's behalf is STILL blocked from personal pages!
    const delegatedPeer = { userId: "usr-elena", teamIds: ["sales"], isDelegatedPeer: true };
    expect(wiki.readPage("personal/elena-notes", delegatedPeer)).toBeNull();
  });

  it("rejects path traversal and writes to reserved system files", () => {
    const { wiki } = tempWiki();

    expect(() =>
      wiki.writePage("../../etc/passwd", {
        title: "Escape",
        visibility: "org-shared",
        ownerCrew: "crew/revenue",
        body: "nope",
      }),
    ).toThrow(/escapes root/i);

    expect(() =>
      wiki.writePage("index.md", {
        title: "Overwrite Index",
        visibility: "org-shared",
        ownerCrew: "crew/revenue",
        body: "nope",
      }),
    ).toThrow(/Reserved/i);
  });
});
