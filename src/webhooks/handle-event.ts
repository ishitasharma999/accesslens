import type { Octokit } from "@octokit/rest";
import type { Db } from "../db/client.js";
import { resyncMember, resyncRepo, resyncTeam } from "../github/targeted.js";

export interface GithubTarget {
  octokit: Octokit;
  org: string;
}

export type HandleResult = { status: "processed"; detail: string } | { status: "ignored"; detail: string };

// The parts of GitHub's payloads we read. Everything is optional because
// payloads differ per event.
interface Payload {
  action?: string;
  repository?: { name?: string };
  team?: { slug?: string };
  member?: { login?: string };
  membership?: { user?: { login?: string } };
  user?: { login?: string };
}

// Map a GitHub event to the smallest resync that brings our snapshot up to date.
// Anything not listed is recorded as ignored; the scheduled full sync covers it.
export async function handleEvent(db: Db, github: GithubTarget | null, event: string, payload: Payload): Promise<HandleResult> {
  if (event === "ping") {
    return { status: "ignored", detail: "ping" };
  }
  if (!github) {
    return { status: "ignored", detail: "GitHub sync not configured; full sync will catch up" };
  }
  const { octokit, org } = github;

  switch (event) {
    // Collaborator added, removed or permission changed on a repo.
    case "member":
    // A team was given access to a repo.
    case "team_add":
    // Repo created, deleted, transferred, visibility changed...
    case "repository": {
      const repo = payload.repository?.name;
      if (!repo) break;
      if (event === "repository" && payload.action === "deleted") {
        // A deleted repo cannot be fetched; an empty resync is not possible, so
        // let the full sync drop it.
        return { status: "ignored", detail: "repository deleted; full sync will remove it" };
      }
      const count = await resyncRepo(db, octokit, org, repo);
      return { status: "processed", detail: `repo ${repo}: ${count} permissions` };
    }

    // Someone added to or removed from a team.
    case "membership": {
      const slug = payload.team?.slug;
      if (!slug) break;
      const count = await resyncTeam(db, octokit, org, slug);
      return { status: "processed", detail: `team ${slug}: ${count} members` };
    }

    // Org membership: member_added, member_removed, member_invited.
    case "organization": {
      const login = payload.membership?.user?.login ?? payload.user?.login;
      if (!login) break;
      const result = await resyncMember(db, octokit, org, login);
      return { status: "processed", detail: `member ${login.toLowerCase()}: ${result}` };
    }
  }

  return { status: "ignored", detail: `event ${event}${payload.action ? `.${payload.action}` : ""} not handled` };
}
