/**
 * Server-side GitHub Actions helpers for the admin console.
 *
 * Long syncs must not run inside a request (a full refresh takes hours), so the
 * console dispatches the same workflows the schedule uses and links to the run.
 * Requires GITHUB_DISPATCH_TOKEN: a fine-grained PAT with "Actions: write" (and
 * "Metadata: read") on the fork that actually runs the schedules.
 */

const API = 'https://api.github.com';

export interface GithubRun {
  id: number;
  name: string;
  event: string;
  status: string;
  conclusion: string | null;
  createdAt: string;
  url: string;
  branch: string;
}

export type GithubTokenKind = 'fine-grained' | 'classic' | 'oauth' | 'unknown';

/**
 * A `github_pat_…` token is a fine-grained PAT (scoped to one repo). `gho_…` is
 * the gh CLI's OAuth token and `ghp_…` a classic PAT — both grant far more
 * access than dispatching one workflow needs, so the console warns when it sees
 * one of those instead of failing silently.
 */
export function tokenKind(token: string): GithubTokenKind {
  if (!token) return 'unknown';
  if (token.startsWith('github_pat_')) return 'fine-grained';
  if (token.startsWith('ghp_')) return 'classic';
  if (token.startsWith('gho_') || token.startsWith('ghu_') || token.startsWith('ghs_')) return 'oauth';
  return 'unknown';
}

export function githubConfig() {
  const token = process.env.GITHUB_DISPATCH_TOKEN || '';
  const repo = process.env.GITHUB_REPO || 'rizwandigitaltribe-byte/carrier-snapshot';
  return { token, repo, configured: Boolean(token), kind: tokenKind(token) };
}

async function gh<T>(path: string, init: RequestInit = {}): Promise<T> {
  const { token, repo } = githubConfig();
  if (!token) {
    throw new Error(
      'GITHUB_DISPATCH_TOKEN is not set, so manual runs cannot be started from the console.'
    );
  }
  const res = await fetch(`${API}/repos/${repo}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 300);
    throw new Error(`GitHub API ${res.status}: ${body || res.statusText}`);
  }
  return (res.status === 204 ? null : await res.json()) as T;
}

/** Queue a workflow run on the default branch (same code path as the schedule). */
export async function dispatchWorkflow(workflowFile: string, ref = 'main'): Promise<void> {
  await gh(`/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`, {
    method: 'POST',
    body: JSON.stringify({ ref }),
  });
}

/** Most recent workflow runs, newest first (queued and in-progress included). */
export async function listWorkflowRuns(limit = 15): Promise<GithubRun[]> {
  try {
    const data = await gh<{
      workflow_runs: {
        id: number;
        name: string;
        event: string;
        status: string;
        conclusion: string | null;
        created_at: string;
        html_url: string;
        head_branch: string;
      }[];
    }>(`/actions/runs?per_page=${limit}`);
    return (data.workflow_runs || []).map((run) => ({
      id: run.id,
      name: run.name,
      event: run.event,
      status: run.status,
      conclusion: run.conclusion,
      createdAt: run.created_at,
      url: run.html_url,
      branch: run.head_branch,
    }));
  } catch {
    return [];
  }
}

/** Runs that are queued or executing right now (used to disable the buttons). */
export function activeRuns(runs: GithubRun[]): GithubRun[] {
  return runs.filter((run) => run.status === 'queued' || run.status === 'in_progress');
}

export function runUrl(repoRelativeId: number): string {
  const { repo } = githubConfig();
  return `https://github.com/${repo}/actions/runs/${repoRelativeId}`;
}
