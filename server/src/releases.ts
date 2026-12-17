import { valid } from "semver";

export const RELEASE_REFRESH_CRON = "0 * * * *";
const LATEST_RELEASE_URL = "https://api.github.com/repos/JacobStephens2/nightloch/releases/latest";
/** scripts/release.sh attaches the installer under this name, so this link always gets the latest one. */
export const LATEST_INSTALLER_URL = "https://github.com/JacobStephens2/nightloch/releases/latest/download/Nightloch.pkg";

/** Refresh once per hour so serving a Dashboard never depends on GitHub being reachable. */
export async function refreshLatestRelease(db: D1Database, fetchRelease: typeof fetch = fetch): Promise<void> {
  const response = await fetchRelease(LATEST_RELEASE_URL, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "Nightloch" },
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 404) {
    await db.prepare("DELETE FROM latest_release WHERE id = 1").run();
    return;
  }
  if (!response.ok) throw new Error(`Release lookup returned HTTP ${response.status}`);

  const release = await response.json<{ tag_name?: unknown }>();
  const version = typeof release?.tag_name === "string" ? valid(release.tag_name) : null;
  if (!version) throw new Error("The latest Nightloch Release tag is not a semantic version");

  await db.prepare(
    `INSERT INTO latest_release (id, version) VALUES (1, ?)
     ON CONFLICT(id) DO UPDATE SET version = excluded.version`
  ).bind(version).run();
}

export async function latestReleaseVersion(db: D1Database): Promise<string | null> {
  return db.prepare("SELECT version FROM latest_release WHERE id = 1").first<string>("version");
}
