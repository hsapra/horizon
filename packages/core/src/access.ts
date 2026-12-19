import type { CrewAudience, Goal } from "./goals.js";

export type OrgRole = "admin" | "builder" | "member";

export function roleFromLabel(label: string): OrgRole {
  const lower = label.trim().toLowerCase();
  if (lower === "org admin" || lower === "admin") {
    return "admin";
  }
  if (lower === "crew builder" || lower === "builder" || lower === "vp revops (builder)") {
    return "builder";
  }
  return "member";
}

export type CrewAccessLevel = "owner" | "steer" | "read" | "none";

export interface CrewAccessPerson {
  readonly userId: string;
  readonly teams: readonly string[];
}

export type GoalAccessTarget = Pick<Goal, "owner" | "viewers" | "editors">;

export function teamSlug(team: string): string {
  return team
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
}

function canonicalTeamText(team: string): string {
  return team.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

export type TeamNameResolution =
  | { readonly ok: true; readonly teams: readonly string[]; readonly orgTeams: readonly string[] }
  | {
      readonly ok: false;
      readonly error: "invalid_team" | "team_collision";
      readonly message: string;
    };

export function resolveTeamNames(
  incoming: readonly string[],
  existing: readonly string[],
): TeamNameResolution {
  const bySlug = new Map<string, string>();
  const orgTeams: string[] = [];
  for (const raw of existing) {
    const clean = raw.normalize("NFKC").trim().replace(/\s+/g, " ");
    const slug = teamSlug(clean);
    if (!clean || !slug || bySlug.has(slug)) continue;
    bySlug.set(slug, clean);
    orgTeams.push(clean);
  }
  const seen = new Set<string>();
  const teams: string[] = [];
  for (const raw of incoming) {
    const clean = raw.normalize("NFKC").trim().replace(/\s+/g, " ");
    const slug = teamSlug(clean);
    if (!clean || !slug) {
      return {
        ok: false,
        error: "invalid_team",
        message: "Team name must include at least one letter or number.",
      };
    }
    const prev = bySlug.get(slug);
    if (prev) {
      if (canonicalTeamText(prev) !== canonicalTeamText(clean)) {
        return {
          ok: false,
          error: "team_collision",
          message: `Team name "${clean}" conflicts with existing team "${prev}".`,
        };
      }
      if (!seen.has(slug)) {
        seen.add(slug);
        teams.push(prev);
      }
      continue;
    }
    bySlug.set(slug, clean);
    orgTeams.push(clean);
    seen.add(slug);
    teams.push(clean);
  }
  return { ok: true, teams, orgTeams };
}

export function normalizeCrewAudience(
  audience: CrewAudience | null | undefined,
  ownerId?: string,
): CrewAudience | undefined {
  if (!audience) return undefined;
  const ownerClean = ownerId?.trim() ?? "";
  const seenMembers = new Set<string>();
  const memberIds: string[] = [];
  for (const raw of audience.memberIds) {
    const clean = raw.trim();
    if (!clean || clean === ownerClean || seenMembers.has(clean)) continue;
    seenMembers.add(clean);
    memberIds.push(clean);
  }
  const seenTeams = new Set<string>();
  const teams: string[] = [];
  for (const raw of audience.teams) {
    const clean = raw.trim();
    const key = teamSlug(clean);
    if (!clean || !key || seenTeams.has(key)) continue;
    seenTeams.add(key);
    teams.push(clean);
  }
  const everyone = audience.everyone === true;
  if (!everyone && memberIds.length === 0 && teams.length === 0) return undefined;
  return {
    memberIds,
    teams,
    ...(everyone ? { everyone: true } : {}),
  };
}

function matchesAudience(
  audience: CrewAudience | undefined,
  userId: string,
  personTeamSlugs: ReadonlySet<string>,
): boolean {
  if (!audience) return false;
  if (audience.everyone === true) return true;
  if (userId && audience.memberIds.some((id) => id.trim() === userId)) return true;
  if (personTeamSlugs.size === 0) return false;
  return audience.teams.some((t) => {
    const key = teamSlug(t);
    return key.length > 0 && personTeamSlugs.has(key);
  });
}

export function isPrivateCrew(goal: GoalAccessTarget): boolean {
  const owner = goal.owner?.trim() ?? "";
  return !normalizeCrewAudience(goal.viewers, owner) && !normalizeCrewAudience(goal.editors, owner);
}

export function crewAccessLevel(goal: GoalAccessTarget, person: CrewAccessPerson): CrewAccessLevel {
  const owner = goal.owner?.trim() ?? "";
  const userId = person.userId.trim();
  if (!owner || !userId) return "none";
  if (owner === userId) return "owner";
  const personTeamSlugs = new Set<string>();
  for (const t of person.teams) {
    const key = teamSlug(t);
    if (key) personTeamSlugs.add(key);
  }
  if (matchesAudience(goal.editors, userId, personTeamSlugs)) return "steer";
  if (matchesAudience(goal.viewers, userId, personTeamSlugs)) return "read";
  return "none";
}
