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

    expect(() =>
      wiki.writePage("notes/private", {
        title: "Personal notes",
        visibility: "personal:owner",
        ownerCrew: "writer",
        tags: ["tag\nvisibility: org-shared"],
        body: "private",
      }),
    ).toThrow("Invalid page metadata");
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

  it("maintains SCHEMA.md, immutable raw/ archives, [[wikilink]] backlinks, hybrid search, and lint reports", () => {
    const { dir, wiki } = tempWiki();
    const schema = wiki.ensureSchema("Acme");
    expect(schema).toContain("Acme — Company LLM Wiki Schema");

    const rawPath = wiki.archiveRaw("onboarding/github.md", "# GitHub Snapshot\n- acme/core");
    expect(rawPath).toBe("raw/onboarding/github.md");
    expect(readFileSync(join(dir, rawPath), "utf8")).toContain("acme/core");

    wiki.writePage("company/overview", {
      title: "Acme Overview",
      visibility: "org-shared",
      ownerCrew: "Wiki Librarian",
      summary: "Core architecture linking to [[repos/horizon]] and [[systems/missing]].",
      tags: ["company", "architecture"],
      sources: [rawPath],
      body: "## Summary\nAcme builds autonomous crews in [[repos/horizon]] and talks to [[systems/missing]].\n\n## Key Facts\n- Uses TypeScript workspaces with strict typechecking and Vitest.",
      op: "bootstrap",
      reason: "Initial company overview",
    });
    wiki.writePage("repos/horizon", {
      title: "Horizon Repository",
      visibility: "org-shared",
      ownerCrew: "Wiki Librarian",
      tags: ["repo", "migrations"],
      sources: [rawPath],
      body: "## Summary\nPrimary monorepo.\n\n## Contradictions & Open Questions\n- Contradiction: README mentions port 3000 but server defaults to 4310.",
      status: "needs_review",
      op: "ingest",
    });

    // Backlinks computed automatically on readPage
    const repoPage = wiki.readPage("repos/horizon", { teamIds: [] });
    expect(repoPage?.backlinks).toEqual(["company/overview.md"]);

    // Hybrid search matches morphological variants ("migration" -> "migrations") & excludes raw/
    const hits = wiki.search("migration monorepo", { teamIds: [] });
    expect(hits[0]?.path).toBe("repos/horizon.md");
    expect(hits.every((h) => !h.path.startsWith("raw/"))).toBe(true);

    // Lint flags broken [[systems/missing.md]], thin page, and contradiction
    const report = wiki.lint({ teamIds: [] });
    expect(report.totalPages).toBe(2);
    expect(report.brokenLinks).toEqual([
      { from: "company/overview.md", target: "systems/missing.md" },
    ]);
    expect(report.contradictions.map((c) => c.path)).toEqual(["repos/horizon.md"]);
  });
});
