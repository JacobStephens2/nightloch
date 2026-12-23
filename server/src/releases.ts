import { gt, valid } from "semver";
import type { DeviceKind } from "./macs";

export const RELEASE_REFRESH_CRON = "0 * * * *";
const RELEASES_URL = "https://api.github.com/repos/JacobStephens2/nightloch/releases";
const RELEASE_TAG = /^(v|android-v)(\d+\.\d+\.\d+)$/;
const MAC_INSTALLER = "Nightloch.pkg";

interface GitHubRelease {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  published_at: string | null;
  assets: { name: string; state: string }[];
}

export type ReleaseVersions = Record<DeviceKind, string | null>;

/** scripts/release.sh attaches Nightloch.pkg to the Mac's v-prefixed tag. */
export function macInstallerUrl(version: string): string {
  return `https://github.com/JacobStephens2/nightloch/releases/download/v${encodeURIComponent(version)}/${MAC_INSTALLER}`;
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
  const macVersionsByTag = new Map<string, string>();
  const options: RequestInit = {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "Nightloch" },
    signal: AbortSignal.timeout(10_000),
  };
  let next: string | undefined = `${RELEASES_URL}?per_page=100`;
  while (next) {
    const response: Response = await fetchReleases(next, options);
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
      const hasInstaller = release.assets?.some(({ name, state }) =>
        state === "uploaded" && (kind === "mac" ? name === MAC_INSTALLER : name.endsWith(".apk"))
      );
      if (!hasInstaller) continue;
      if (kind === "mac") macVersionsByTag.set(release.tag_name, version);
      const previous = latest[kind];
      if (!previous || publishedAt > previous.publishedAt ||
          (publishedAt === previous.publishedAt && gt(version, previous.version))) {
        latest[kind] = { version, publishedAt };
      }
    }
    next = response.headers.get("Link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
  }

  const phoneWrite = cacheRelease(db, "latest_phone_release", latest.phone?.version);
  let macVersion = latest.mac?.version;
  try {
    if (macVersion !== undefined) {
      // Preserve the Operator's latest designation when it points to a Mac installer.
      const response = await fetchReleases(`${RELEASES_URL}/latest`, options);
      if (response.ok) {
        const { tag_name } = await response.json<Pick<GitHubRelease, "tag_name">>();
        macVersion = macVersionsByTag.get(tag_name) ?? macVersion;
      } else if (response.status !== 404) {
        throw new Error(`Latest Release lookup returned HTTP ${response.status}`);
      }
    }
  } catch (error) {
    // The list settled the Phone version even if the Mac designation is unavailable.
    await phoneWrite.run();
    throw error;
  }

  await db.batch([cacheRelease(db, "latest_release", macVersion), phoneWrite]);
}

export async function latestReleaseVersions(db: D1Database): Promise<ReleaseVersions> {
  const versions = await db.prepare(`SELECT
    (SELECT version FROM latest_release WHERE id = 1) AS mac,
    (SELECT version FROM latest_phone_release WHERE id = 1) AS phone`
  ).first<ReleaseVersions>();
  return versions!;
}
