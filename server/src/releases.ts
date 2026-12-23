import { gt, valid } from "semver";
import type { DeviceKind } from "./macs";

export const RELEASE_REFRESH_CRON = "0 * * * *";
const RELEASES_URL = "https://api.github.com/repos/JacobStephens2/nightloch/releases?per_page=100";
const RELEASE_TAG = /^(v|android-v)(\d+\.\d+\.\d+)$/;

interface GitHubRelease {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  published_at: string | null;
}

export type ReleaseVersions = Record<DeviceKind, string | null>;

/** scripts/release.sh attaches Nightloch.pkg to the Mac's v-prefixed tag. */
export function macInstallerUrl(version: string): string {
  return `https://github.com/JacobStephens2/nightloch/releases/download/v${encodeURIComponent(version)}/Nightloch.pkg`;
}

function cacheRelease(db: D1Database, table: "latest_release" | "latest_phone_release", version?: string) {
  if (version === undefined) return db.prepare(`DELETE FROM ${table} WHERE id = 1`);
  return db.prepare(
    `INSERT INTO ${table} (id, version) VALUES (1, ?)
     ON CONFLICT(id) DO UPDATE SET version = excluded.version`
  ).bind(version);
}

/** Refresh once per hour so serving a Dashboard never depends on GitHub being reachable. */
export async function refreshLatestReleases(db: D1Database, fetchReleases: typeof fetch = fetch): Promise<void> {
  const latest: Partial<Record<DeviceKind, { version: string; publishedAt: number }>> = {};
  const signal = AbortSignal.timeout(10_000);
  let next: string | undefined = RELEASES_URL;
  while (next) {
    const response: Response = await fetchReleases(next, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "Nightloch" },
      signal,
    });
    if (!response.ok) throw new Error(`Release lookup returned HTTP ${response.status}`);
    const releases = await response.json<GitHubRelease[]>();
    if (!Array.isArray(releases)) throw new Error("Release lookup did not return a list");

    for (const release of releases) {
      if (release.draft || release.prerelease || !release.published_at) continue;
      const tag = RELEASE_TAG.exec(release.tag_name);
      if (!tag) continue;
      const version = valid(tag[2]);
      const publishedAt = Date.parse(release.published_at);
      if (!version || !Number.isFinite(publishedAt)) continue;

      const kind = tag[1] === "v" ? "mac" : "phone";
      const previous = latest[kind];
      if (!previous || publishedAt > previous.publishedAt ||
          (publishedAt === previous.publishedAt && gt(version, previous.version))) {
        latest[kind] = { version, publishedAt };
      }
    }
    next = response.headers.get("Link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
  }

  await db.batch([
    cacheRelease(db, "latest_release", latest.mac?.version),
    cacheRelease(db, "latest_phone_release", latest.phone?.version),
  ]);
}

export async function latestReleaseVersions(db: D1Database): Promise<ReleaseVersions> {
  const versions = await db.prepare(`SELECT
    (SELECT version FROM latest_release WHERE id = 1) AS mac,
    (SELECT version FROM latest_phone_release WHERE id = 1) AS phone`
  ).first<ReleaseVersions>();
  return versions!;
}
