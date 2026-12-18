import type { CrewAudience, Goal } from "./goals.js";

export type CrewAccessLevel = "owner" | "steer" | "read" | "none";

export interface CrewAccessPerson {
  readonly userId: string;
  readonly teams: readonly string[];
  readonly role: string;
}

export type GoalAccessTarget = Pick<Goal, "owner" | "viewers" | "editors">;

export function teamSlug(team: string): string {
  return team
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function normalizeCrewAudience(
  audience: CrewAudience | undefined,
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

function hasOtherReader(audience: CrewAudience | undefined, ownerId: string): boolean {
  if (!audience) return false;
  if (audience.everyone === true) return true;
  if (audience.teams.some((t) => teamSlug(t).length > 0)) return true;
  return audience.memberIds.some((id) => {
    const clean = id.trim();
    return clean.length > 0 && clean !== ownerId;
  });
}

export function isPrivateCrew(goal: GoalAccessTarget): boolean {
  const owner = goal.owner?.trim() ?? "";
  return !hasOtherReader(goal.viewers, owner) && !hasOtherReader(goal.editors, owner);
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
