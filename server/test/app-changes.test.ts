import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it } from "vitest";
import inferredInstall from "../../contracts/app-change-inferred-install.json";
import install from "../../contracts/app-change-install.json";
import packageOnlyRemoval from "../../contracts/app-change-remove-package-only.json";
import removal from "../../contracts/app-change-remove.json";
import { signPayload } from "../src/hmac";
import { EmailMessage, Env } from "../src/types";
import { createWorker } from "../src/worker";

const ORIGIN = "https://app.nightloch.com";
const NOW = Date.parse("2026-12-15T15:10:00Z") / 1000;
const OWNER = "alex@example.com";
const PARTNER = "sam@example.com";
const OPERATOR = "operator@example.com";
const DASHBOARD = "/accounts/2/dashboard";
const PHONE_ID = "pocket-phone";
const PHONE_KEY = "pocket-signing-key";

function setup(overrides: Partial<Env> = {}, beforeSend?: (message: EmailMessage) => void | Promise<void>) {
  let now = NOW;
  const sent: EmailMessage[] = [];
  const settings = { ...env, OPERATOR_EMAIL: OPERATOR, ...overrides };
  const worker = createWorker({
    clock: { now: () => new Date(now * 1000) },
    mailSender: { async send(message) { await beforeSend?.(message); sent.push(message); } },
    onionooFetcher: async () => '{"relays":[]}',
  });
  function request(path: string, init?: RequestInit) {
    return worker.fetch(new Request(new URL(path, ORIGIN), init), settings);
  }
  function post(path: string, fields: Record<string, string>, cookie?: string) {
    return request(path, {
      method: "POST",
      body: new URLSearchParams(fields),
      headers: cookie ? { Cookie: cookie } : {},
    });
  }
  async function signIn(email: string, prefix = "") {
    expect((await post(`${prefix}/login`, { email })).status).toBe(200);
    const token = sent.pop()!.text.match(/\/auth\?token=([a-f0-9]{64})/)![1];
    const response = await post(`${prefix}/auth`, { token });
    expect(response.status).toBe(303);
    return response.headers.get("Set-Cookie")!.split(";")[0];
  }
  async function checkIn(payload: unknown, macId = PHONE_ID, key = PHONE_KEY) {
    const body = JSON.stringify(payload);
    return request("/v1/app-change", {
      method: "POST",
      body,
      headers: {
        "X-Nightloch-Mac-Id": macId,
        "X-Nightloch-Timestamp": String(now),
        "X-Nightloch-Signature": await signPayload(key, now, body, macId),
      },
    });
  }
  const dashboard = (cookie: string, path = DASHBOARD) => request(path, { headers: { Cookie: cookie } });
  const advance = (seconds: number) => { now += seconds; };
  const scheduled = (changes: Partial<Env> = {}) =>
    worker.scheduled({ cron: "* * * * *" } as ScheduledController, { ...settings, ...changes });
  return { advance, checkIn, dashboard, post, request, scheduled, sent, signIn };
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM accounts WHERE id IN (1, 2)"),
    env.DB.prepare("DELETE FROM sessions WHERE is_operator = 1"),
    env.DB.prepare("INSERT INTO accounts (id, monitored_user_email, created_at) VALUES (1, ?, ?), (2, ?, ?)")
      .bind("other@example.com", NOW, OWNER, NOW),
    env.DB.prepare("INSERT INTO partners (account_id, name, email) VALUES (2, 'Sam', ?)")
      .bind(PARTNER),
    env.DB.prepare("INSERT INTO macs (id, account_id, signing_key, kind, name) VALUES (?, 2, ?, 'phone', 'Pocket')")
      .bind(PHONE_ID, PHONE_KEY),
  ]);
});

function appChanges(page: string): string {
  return page.match(/<h2[^>]*>App Changes<\/h2>([\s\S]*?)<\/section>/)?.[1] ?? "";
}

function browserInstall(changeId: string, time: string) {
  return {
    ...install, changeId, seenAt: `2026-12-15T${time}Z`,
    app: { ...install.app, displayName: "Example Browser", opensWebLinks: true },
  };
}

function appRemoval(changeId: string, seenAt: string) {
  return { ...removal, changeId, seenAt };
}

function watchedRows(page: string): string[] {
  return [...page.matchAll(/<tr>[\s\S]*?<\/tr>/g)].map(([row]) => row)
    .filter((row) => row.includes("Watched App installed"));
}

it("emails once for an inferred install of a named Watched App and shows an already finished Episode", async () => {
  const { advance, checkIn, dashboard, scheduled, sent, signIn } = setup();
  const partner = await signIn(PARTNER);
  const app = { packageName: "org.torproject.torbrowser" };
  const change = { ...inferredInstall, app, seenAt: "2026-12-15T15:10:00Z" };
  const deliveries = await Promise.all([checkIn(change), checkIn(change)]);
  expect(deliveries.map((response) => response.status)).toEqual([200, 200]);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ to: [PARTNER], cc: [OWNER] });
  expect(sent[0].text).toContain(app.packageName);
  expect(sent[0].text).toMatch(/inferred[\s\S]*installed and removed while Nightloch wasn't running[\s\S]*exact install time is unknown/i);

  const page = await (await dashboard(partner)).text();
  const rows = watchedRows(page);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toContain("Install inferred");
  expect(rows[0]).toContain("Exact time unknown");
  expect(rows[0]).toContain("Installed and removed while Nightloch wasn't running");
  expect(rows[0]).toContain("We talked about this");
  expect(rows[0]).not.toContain("Still installed");
  expect(appChanges(page)).toContain("Install inferred");

  advance(Date.parse("2026-12-21T01:00:00Z") / 1000 - NOW);
  await scheduled();
  const report = sent.find(({ subject }) => subject.startsWith("Weekly Accountability Report"));
  const line = report?.text.split("\n").find((entry) => entry.includes(app.packageName));
  expect(line).toMatch(/inferred[\s\S]*exact install time is unknown/i);
  expect(line).not.toContain("in-week");
});

it("records other inferred installs by name without an Alert and accepts legacy removals", async () => {
  const { checkIn, dashboard, sent, signIn } = setup();
  const partner = await signIn(PARTNER);
  const legacy = { ...packageOnlyRemoval, changeId: "legacy-removal", app: { packageName: "org.torproject.torbrowser" } };
  expect((await checkIn(legacy)).status).toBe(200);
  expect((await checkIn(inferredInstall)).status).toBe(200);
  expect((await checkIn({
    ...inferredInstall, changeId: "invalid-facts", app: { packageName: "example.browser", opensWebLinks: true },
  })).status).toBe(400);
  expect(sent).toHaveLength(0);

  const page = await (await dashboard(partner)).text();
  expect(appChanges(page)).toMatch(/com\.example\.weather[\s\S]*Install inferred/);
  expect(appChanges(page)).toMatch(/org\.torproject\.torbrowser[\s\S]*Removed/);
  expect(watchedRows(page)).toHaveLength(0);
});

it("alerts the Partner once when Kanopy is installed without opening web links", async () => {
  const { checkIn, dashboard, sent, signIn } = setup();
  const partner = await signIn(PARTNER);
  const kanopy = { ...install, app: { ...install.app, packageName: "com.kanopy", displayName: "Kanopy" } };
  expect((await checkIn(kanopy)).status).toBe(200);
  expect((await checkIn(kanopy)).status).toBe(200);
  expect(sent).toHaveLength(1);
  expect(sent[0].to).toContain(PARTNER);
  expect(sent[0].text).toContain("Kanopy");
  expect(watchedRows(await (await dashboard(partner)).text())[0]).toContain("Kanopy");
});

it("covers App Changes between consecutive Sunday reports across the fall clock change", async () => {
  const { advance, checkIn, scheduled, sent } = setup();
  const previousReport = Date.parse("2026-10-26T00:00:00Z") / 1000;
  const nextReport = Date.parse("2026-11-02T01:00:00Z") / 1000;
  const changeTime = "2026-10-26T00:30:00Z";

  advance(previousReport - NOW);
  await scheduled();
  advance(30 * 60);
  expect((await checkIn({
    ...browserInstall("dst-browser", "15:10:00"),
    seenAt: changeTime,
  })).status).toBe(200);
  expect((await checkIn({
    ...install,
    changeId: "dst-other",
    seenAt: changeTime,
  })).status).toBe(200);

  advance(nextReport - previousReport - 30 * 60);
  await scheduled();

  const reports = sent.filter(({ subject }) => subject.startsWith("Weekly Accountability Report"));
  expect(reports).toHaveLength(2);
  expect(reports[0].text).toContain("No App Changes this week.");
  expect(reports[1].text).toMatch(/Example Browser[\s\S]*1 other App Change/);
});

it("accounts for both types of App Changes when Eastern time falls back", async () => {
  const { advance, checkIn, scheduled, sent } = setup();
  const firstReportAt = Date.parse("2026-10-26T00:00:00Z") / 1000;
  const changeAt = Date.parse("2026-10-26T00:30:00Z") / 1000;
  const secondReportAt = Date.parse("2026-11-02T01:00:00Z") / 1000;
  const seenAt = new Date(changeAt * 1000).toISOString();

  advance(firstReportAt - NOW);
  await scheduled();
  expect(sent.find(({ subject }) => subject === "Weekly Accountability Report (2026-10-25)")?.text)
    .toContain("No App Changes this week.");

  advance(changeAt - firstReportAt);
  expect((await checkIn({ ...browserInstall("fall-browser", "00:30:00"), seenAt })).status).toBe(200);
  expect((await checkIn({ ...install, changeId: "fall-notes", seenAt })).status).toBe(200);

  advance(secondReportAt - changeAt);
  await scheduled();
  const report = sent.find(({ subject }) => subject === "Weekly Accountability Report (2026-11-01)");
  expect.soft(report?.text).toContain("Watched App installed (Example Browser)");
  expect.soft(report?.text).toContain("1 other App Change (details at https://app.nightloch.com/accounts/2/dashboard)");
});

it("counts an App Change that arrives after the Report for the week it was seen", async () => {
  const { advance, checkIn, dashboard, scheduled, sent, signIn } = setup();
  const reportAt = Date.parse("2026-12-21T01:00:00Z") / 1000;
  const seenAt = "2026-12-21T00:30:00Z";

  advance(reportAt - NOW);
  await scheduled();
  expect((await checkIn({ ...install, changeId: "late-notes", seenAt })).status).toBe(200);
  expect((await checkIn({ ...browserInstall("late-browser", "00:30:00"), seenAt })).status).toBe(200);
  const partner = await signIn(PARTNER);
  expect(appChanges(await (await dashboard(partner)).text())).toContain("Paper Notes");

  advance(Date.parse("2026-12-28T01:00:00Z") / 1000 - reportAt);
  await scheduled();
  const reports = () => sent.filter(({ subject }) => subject.startsWith("Weekly Accountability Report"));
  const text = reports().at(-1)?.text ?? "";
  expect(text).toContain("Watched App installed (Example Browser)");
  expect(text).toContain("1 other App Change");
  expect(text).not.toContain("No App Changes this week.");
  expect(text).not.toContain("Paper Notes");

  advance(7 * 86_400);
  await scheduled();
  const following = reports().at(-1)?.text ?? "";
  expect(following).toContain("No App Changes this week.");
  expect(following).not.toContain("Example Browser");
  expect(following).not.toContain("1 other App Change");
});

it.each([
  ["this week", "2026-12-21T01:30:00Z"],
  ["after missing the previous Report", "2026-12-20T00:30:00Z"],
])("retries a failed weekly Report with both pairs of App Changes seen %s", async (_, seenAt) => {
  const subject = "Weekly Accountability Report (2026-12-27)";
  let failed = false;
  const { advance, checkIn, scheduled, sent } = setup({}, (message) => {
    if (message.subject === subject && !failed) {
      failed = true;
      throw new Error("Simulated mail transport failure");
    }
  });
  const reports = () => sent.filter((message) => message.subject.startsWith("Weekly Accountability Report"));
  async function installPair(id: string, watched: string, ordinary: string) {
    for (const [kind, displayName] of [["watched", watched], ["ordinary", ordinary]]) {
      expect((await checkIn({
        ...install, changeId: `${id}-${kind}`, seenAt,
        app: { ...install.app, packageName: `com.example.${id}.${kind}`, displayName, opensWebLinks: kind === "watched" },
      })).status).toBe(200);
    }
  }

  const previousReport = Date.parse("2026-12-21T01:00:00Z") / 1000;
  advance(previousReport - NOW);
  await scheduled();
  expect(reports()).toHaveLength(1);

  advance(7 * 86_400);
  await installPair("first", "First Browser", "Paper Notes");
  await scheduled();
  expect(failed).toBe(true);
  expect(reports()).toHaveLength(1);

  await installPair("second", "Second Browser", "Private Calendar");
  advance(60);
  await scheduled();
  expect(reports()).toHaveLength(2);
  const retry = reports()[1];
  expect(retry).toMatchObject({ subject, to: [PARTNER], cc: [OWNER] });
  expect(retry.text.match(/First Browser/g)).toEqual(["First Browser"]);
  expect(retry.text.match(/Second Browser/g)).toEqual(["Second Browser"]);
  expect(retry.text).toContain("2 other App Changes");
  expect(retry.text).not.toMatch(/Paper Notes|Private Calendar/);

  advance(60);
  await scheduled();
  expect(reports()).toHaveLength(2);
  advance(7 * 86_400);
  await scheduled();
  expect(reports()).toHaveLength(3);
  expect(reports()[2].text).toContain("No App Changes this week.");
  expect(reports()[2].text).not.toMatch(/First Browser|Second Browser|Paper Notes|Private Calendar/);
});

it("names only this week's Watched App installs and counts the other App Changes", async () => {
  const { advance, checkIn, scheduled, sent } = setup({ WATCHED_APP_PACKAGES: "com.example.reader" });
  expect((await checkIn({
    ...browserInstall("prior-week", "15:10:00"),
    seenAt: "2026-12-14T00:55:00Z",
    app: { ...install.app, opensWebLinks: true, displayName: "Previous Browser" },
  })).status).toBe(200);
  expect((await checkIn(browserInstall("browser", "15:10:00"))).status).toBe(200);
  expect((await checkIn({
    ...install, changeId: "reader", seenAt: "2026-12-15T15:10:00Z",
    app: { ...install.app, packageName: "com.example.reader", displayName: "Example Reader" },
  })).status).toBe(200);
  expect((await checkIn(appRemoval("browser-removed", "2026-12-15T15:10:00Z"))).status).toBe(200);
  const otherNames = ["Paper Notes", "Example Weather", "Example Calendar", "Example Photos"];
  for (const [index, displayName] of otherNames.entries()) {
    expect((await checkIn({
      ...install, changeId: `other-${index}`, seenAt: "2026-12-15T15:10:00Z",
      app: { ...install.app, packageName: `com.example.app${index}`, displayName },
    })).status).toBe(200);
  }

  advance(Date.parse("2026-12-21T01:00:00Z") / 1000 - NOW);
  await scheduled();
  const report = sent.find(({ subject }) => subject.startsWith("Weekly Accountability Report"));
  expect(report).toMatchObject({ to: [PARTNER], cc: [OWNER] });
  expect(report!.text).toContain("Example Browser");
  expect(report!.text).toContain("Example Reader");
  expect(report!.text).toContain("5 other App Changes (details at https://app.nightloch.com/accounts/2/dashboard)");
  expect(report!.text).not.toContain("Previous Browser");
  for (const name of otherNames) expect(report!.text).not.toContain(name);
});

it("reports a quiet Phone week and includes Phone Blind Spots in the email", async () => {
  const { advance, dashboard, scheduled, sent, signIn } = setup();
  advance(Date.parse("2026-12-21T01:00:00Z") / 1000 - NOW);
  await scheduled();
  const report = sent.find(({ subject }) => subject.startsWith("Weekly Accountability Report"));
  expect(report?.text).toContain("App Changes:\n  No App Changes this week.");
  expect(report?.text).toContain("Phone Pocket: Awake & reporting 0.0h");
  expect(report?.text).toContain("[Phone Pocket] EverAccountable installation: not checked");
  expect(report?.text).toContain("other devices (hotspot, another computer)");
  expect(report?.text).not.toContain("other devices (phone");
  expect(report?.text).not.toContain("windows hidden without the capture-exclusion flag");
  const phoneBlindSpots = [
    "apps in separate spaces on the Phone",
    "whether an app was opened",
    "Tor, VPNs and proxies used by an app that isn't watched",
  ];
  const page = await (await dashboard(await signIn(PARTNER))).text();
  expect(page).not.toContain("Blind Spots");
  for (const spot of phoneBlindSpots) {
    expect(report?.text).toContain(spot);
    expect(page).not.toContain(spot);
  }
});

it("immediately emails Partners with the app, Phone and install time when an app opens web links", async () => {
  const { checkIn, dashboard, sent, signIn } = setup({ DASHBOARD_ONLY_SIGNALS: "watched_app_install" });
  const partner = await signIn(PARTNER);
  expect((await checkIn(browserInstall("browser", "15:10:00"))).status).toBe(200);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ to: [PARTNER], cc: [OWNER] });
  expect(sent[0].text).toMatch(/Example Browser.*10:10 AM EST.*Pocket/);
  const page = await (await dashboard(partner)).text();
  expect(page).toMatch(/Needs a conversation[\s\S]*Watched App installed[\s\S]*Example Browser[\s\S]*<h2[^>]*>App Changes/);
  expect(page).toMatch(/What gets emailed<\/h2>\s*<p>Emailed:[^<]*Watched App installs/);
});

it("gives each reinstall its own Episode and email and closes only the removed install", async () => {
  const { advance, checkIn, dashboard, sent, signIn } = setup();
  const partner = await signIn(PARTNER);
  advance(92 * 60);
  expect((await checkIn(browserInstall("first", "16:42:00"))).status).toBe(200);
  advance(2 * 60);
  expect((await checkIn(appRemoval("removed", "2026-12-15T16:44:00Z"))).status).toBe(200);
  expect(sent).toHaveLength(1);
  advance(6 * 60);
  expect((await checkIn(browserInstall("second", "16:50:00"))).status).toBe(200);
  expect(sent).toHaveLength(2);

  const [second, first] = watchedRows(await (await dashboard(partner)).text());
  expect(first).toMatch(/11:42 AM.*11:44 AM EST \(2m\)/);
  expect(first).toContain("We talked about this");
  expect(second).toMatch(/11:50 AM EST[\s\S]*Still installed/);
  expect(second).not.toContain("We talked about this");
});

it("lets a Partner mark a kept app at 30 minutes and adds a later removal without reopening it", async () => {
  const { advance, checkIn, dashboard, post, scheduled, sent, signIn } = setup();
  const partner = await signIn(PARTNER);
  expect((await checkIn(browserInstall("kept", "15:10:00"))).status).toBe(200);
  advance(1799);
  let [row] = watchedRows(await (await dashboard(partner)).text());
  expect(row).not.toContain("We talked about this");
  advance(1);
  [row] = watchedRows(await (await dashboard(partner)).text());
  expect(row).toMatch(/10:10 AM.*10:40 AM EST \(30m\)/);
  expect(row).toContain("Still installed");
  const id = row.match(/name="id" value="(\d+)"/)?.[1];
  expect(id).toBeDefined();
  expect((await post(`${DASHBOARD}/talked`, { id: id! }, partner)).status).toBe(303);

  advance(2 * 86_400);
  await scheduled();
  expect((await checkIn(appRemoval("after-talk", "2026-12-17T15:40:00Z"))).status).toBe(200);
  const page = await (await dashboard(partner)).text();
  expect(page).toMatch(/Nothing waiting\.[\s\S]*Talked about/);
  [row] = watchedRows(page);
  expect(row).toMatch(/10:40 AM EST \(30m\)[\s\S]*Removed[\s\S]*Dec 17, 2026, 10:40 AM EST/);
  expect(row).toContain("Move back");
  expect(row).not.toContain("Still installed");
  expect(sent).toHaveLength(1);
});

it("matches an out-of-order removal to the preceding install and only emails each install once", async () => {
  const { advance, checkIn, dashboard, sent, signIn } = setup();
  const partner = await signIn(PARTNER);
  advance(3 * 3600);
  expect((await checkIn(appRemoval("backlog-remove", "2026-12-15T16:44:00Z"))).status).toBe(200);
  expect((await checkIn(browserInstall("backlog-reinstall", "16:50:00"))).status).toBe(200);
  const lateInstall = browserInstall("backlog-install", "16:42:00");
  const retries = await Promise.all([checkIn(lateInstall), checkIn(lateInstall)]);
  expect(retries.map((response) => response.status)).toEqual([200, 200]);
  expect(sent).toHaveLength(2);
  expect(sent[1].text).toMatch(/11:42 AM EST[\s\S]*Reported late/);

  const [second, first] = watchedRows(await (await dashboard(partner)).text());
  expect(first).toMatch(/11:42 AM.*11:44 AM EST \(2m\)/);
  expect(second).toMatch(/11:50 AM.*12:20 PM EST \(30m\)[\s\S]*Still installed/);
});

it("retries a failed Alert without opening another Episode or emailing after success", async () => {
  let fail = true;
  const { advance, checkIn, dashboard, scheduled, sent, signIn } = setup({}, (message) => {
    if (fail && message.text.startsWith("Watched App ")) {
      fail = false;
      throw new Error("Simulated mail transport failure");
    }
  });
  const partner = await signIn(PARTNER);
  const browser = browserInstall("retry-alert", "15:10:00");
  expect((await checkIn(browser)).status).toBe(200);
  expect(sent).toHaveLength(0);
  expect(watchedRows(await (await dashboard(partner)).text())).toHaveLength(1);
  advance(60);
  await Promise.all([scheduled(), scheduled(), checkIn(browser)]);
  expect(sent).toHaveLength(1);
  advance(5 * 60);
  await scheduled();
  expect(sent).toHaveLength(1);
  expect(watchedRows(await (await dashboard(partner)).text())).toHaveLength(1);
});

it("emails for every default named package including a package-only discovery, and only shows other VPNs and stores", async () => {
  const { checkIn, dashboard, sent, signIn } = setup();
  const partner = await signIn(PARTNER);
  const namedPackages = [
    "org.torproject.torbrowser", "org.torproject.torbrowser_alpha", "org.torproject.android",
    "org.torproject.android.nightly", "org.torproject.vpn",
  ];
  for (const packageName of namedPackages) {
    expect((await checkIn({
      ...install, changeId: packageName.replaceAll(".", "_"), timeExact: false, app: { packageName },
    })).status).toBe(200);
  }
  expect(sent).toHaveLength(5);
  for (const [i, packageName] of namedPackages.entries()) {
    expect(sent[i].text).toContain(packageName);
    expect(sent[i].text).toContain("The exact install time is unknown.");
  }
  expect((await checkIn({
    ...packageOnlyRemoval, changeId: "gone", app: { packageName: "org.torproject.android" },
  })).status).toBe(200);
  for (const [packageName, displayName] of [["example.vpn", "Example VPN"], ["example.store", "Example Store"]]) {
    expect((await checkIn({ ...install, changeId: displayName.replaceAll(" ", "-"),
      app: { ...install.app, packageName, displayName },
    })).status).toBe(200);
  }
  expect(sent).toHaveLength(5);
  const page = await (await dashboard(partner)).text();
  const changes = appChanges(page);
  expect(changes).toContain("Example Store");
  expect(changes).toContain("Example VPN");
  const rows = watchedRows(page);
  expect(rows).toHaveLength(5);
  const gone = rows.find((row) => row.includes(">org.torproject.android<"));
  expect(gone).toMatch(/Removal found[\s\S]*Exact time unknown/);
});

it("config changes email the old and new named lists and new installs use the new list", async () => {
  const { checkIn, scheduled, sent } = setup({ WATCHED_APP_PACKAGES: "example.old" });
  await scheduled();
  await scheduled({ WATCHED_APP_PACKAGES: "example.new, example.added" });
  await scheduled({ WATCHED_APP_PACKAGES: " example.added,example.new,example.new" });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ to: [PARTNER], cc: [OWNER] });
  expect(sent[0].text).toContain("Watched App packages changed:\n  old: example.old\n  new: example.added, example.new");
  const prior = { ...install, changeId: "already-reported", app: { ...install.app, packageName: "example.new" } };
  expect((await checkIn(prior)).status).toBe(200);
  expect(sent).toHaveLength(1);
  const changed = setup({ WATCHED_APP_PACKAGES: "example.new,example.added" });
  expect((await changed.checkIn(prior)).status).toBe(200);
  expect(changed.sent).toHaveLength(0);
  for (const [changeId, packageName] of [["old-package", "example.old"], ["new-package", "example.new"]]) {
    expect((await changed.checkIn({ ...install, changeId, app: { ...install.app, packageName } })).status).toBe(200);
  }
  expect(changed.sent).toHaveLength(1);
});

it("shows installs and removals below what needs a conversation for the Account's Partner and Monitored User", async () => {
  const { checkIn, dashboard, request, sent, signIn } = setup();
  const partner = await signIn(PARTNER);
  const owner = await signIn(OWNER);
  const other = await signIn("other@example.com");
  expect((await checkIn(install)).status).toBe(200);
  expect((await checkIn(removal)).status).toBe(200);
  expect(sent).toEqual([]);

  for (const cookie of [partner, owner]) {
    const response = await dashboard(cookie);
    expect(response.status).toBe(200);
    const page = await response.text();
    const changes = appChanges(page);
    expect(page).toMatch(/Needs a conversation[\s\S]*<h2[^>]*>App Changes<\/h2>/);
    expect(changes.match(/Paper Notes/g)).toHaveLength(2);
    expect(changes.match(/com\.example\.notes/g)).toHaveLength(2);
    expect(changes.match(/Google Play/g)).toHaveLength(2);
    expect(changes.match(/Pocket/g)).toHaveLength(2);
    expect(changes).toContain("Installed");
    expect(changes).toContain("Removed");
    expect(changes).toContain("10:00 AM EST");
    expect(changes).toContain("10:10 AM EST");
  }

  const otherAccount = await dashboard(other, "/dashboard");
  expect(otherAccount.status).toBe(200);
  expect(await otherAccount.text()).not.toContain("Paper Notes");
  for (const response of [await dashboard(other), await request(DASHBOARD)]) {
    expect(response.status).toBe(303);
    expect(await response.text()).not.toContain("Paper Notes");
  }
});

it("keeps one App Change when the Phone retries, including concurrent deliveries", async () => {
  const { advance, checkIn, dashboard, signIn } = setup();
  const partner = await signIn(PARTNER);
  const responses = await Promise.all([checkIn(removal), checkIn(removal)]);
  expect(responses.map((response) => response.status)).toEqual([200, 200]);
  advance(120);
  expect((await checkIn(removal)).status).toBe(200);
  const changes = appChanges(await (await dashboard(partner)).text());
  expect(changes.match(/Paper Notes/g)).toHaveLength(1);
  expect(changes).not.toContain("Reported late");
});

it("shows when a late change was seen and calls out an unknown exact time", async () => {
  const { checkIn, dashboard, signIn } = setup();
  const partner = await signIn(PARTNER);
  expect((await checkIn(install)).status).toBe(200);
  expect((await checkIn(packageOnlyRemoval)).status).toBe(200);
  const changes = appChanges(await (await dashboard(partner)).text());
  expect(changes).toMatch(/Paper Notes[\s\S]*?10:00 AM EST<\/time> · Reported late/);
  expect(changes).toMatch(/com\.example\.weather[\s\S]*?Found <time[^>]+>[^<]+10:05 AM EST<\/time> · Exact time unknown/);
  expect(changes).toContain("Install source: <bdi>Unknown</bdi>");
});

it("renders a name with controls, markup and an overlong suffix as bounded plain text", async () => {
  const { checkIn, dashboard, signIn } = setup();
  const partner = await signIn(PARTNER);
  const displayName = `<strong>Notes</strong>\u0000\n\u0085\u202e${"x".repeat(400)}`;
  expect((await checkIn({ ...install, app: { ...install.app, displayName } })).status).toBe(200);
  const changes = appChanges(await (await dashboard(partner)).text());
  expect(changes).toContain("&lt;strong&gt;Notes&lt;/strong&gt;");
  expect(changes).not.toContain("<strong>Notes</strong>");
  expect(changes).not.toMatch(/[\u0000\u0085\u202e]/);
  expect(changes).not.toContain("x".repeat(128));
  expect(changes).toContain("com.example.notes");
});

it("accepts App Changes only from a signed Phone and requires a valid change", async () => {
  const { checkIn, dashboard, signIn } = setup();
  const partner = await signIn(PARTNER);
  await env.DB.prepare(
    "INSERT INTO macs (id, account_id, signing_key, name) VALUES ('workshop', 2, 'mac-key', 'Workshop')"
  ).run();
  expect((await checkIn(install, PHONE_ID, "wrong-key")).status).toBe(401);
  expect((await checkIn(install, "workshop", "mac-key")).status).toBe(403);
  for (const invalid of [
    { ...install, kind: "heartbeat" },
    { ...install, changeId: "" },
    { ...install, action: "update" },
    { ...install, seenAt: "no time" },
    { ...install, timeExact: "false" },
    { ...install, app: {} },
  ]) {
    expect((await checkIn(invalid)).status).toBe(400);
  }
  expect(await (await dashboard(partner)).text()).not.toContain("Paper Notes");
});

it("keeps App Changes out of the Operator support view", async () => {
  const { checkIn, dashboard, signIn } = setup();
  const operator = await signIn(OPERATOR, "/operator");
  expect((await checkIn(install)).status).toBe(200);
  const response = await dashboard(operator, "/operator/macs");
  expect(response.status).toBe(200);
  const support = await response.text();
  expect(support).toContain("Device support");
  expect(support).not.toMatch(/App Changes|Paper Notes|com\.example\.notes|Google Play/);
  expect((await dashboard(operator)).status).toBe(303);
});

it("discloses Phone reporting, who sees every app, and retention on the public privacy page", async () => {
  const { request } = setup();
  const response = await request("https://nightloch.com/privacy");
  expect(response.status).toBe(200);
  const page = await response.text();
  expect(page).toMatch(/Phone sends[\s\S]*installed or removed[\s\S]*app name[\s\S]*package name[\s\S]*opens web links[\s\S]*install source[\s\S]*signing certificate fingerprint[\s\S]*when it was seen/);
  expect(page).toContain("Partners see every app by name");
  expect(page).toContain("App Changes for 365 days");
});

it("physically prunes App Changes older than 365 days and keeps newer ones", async () => {
  const { advance, checkIn, scheduled } = setup();
  const oldInstall = { ...install, seenAt: "2026-12-15T14:59:59Z" };
  expect((await checkIn(oldInstall)).status).toBe(200);
  expect((await checkIn(removal)).status).toBe(200);
  advance(365 * 86_400 - 600);
  await scheduled();
  // Lifecycle exception: the Dashboard can't tell us whether a row was physically deleted.
  const storedIds = async () => (await env.DB.prepare("SELECT change_id FROM app_changes").all<{ change_id: string }>())
    .results.map((row) => row.change_id);
  expect(await storedIds()).toEqual([removal.changeId]);
  expect((await checkIn(oldInstall)).status).toBe(200);
  expect(await storedIds()).toEqual([removal.changeId]);
});

it("physically deletes only the departing Account's App Changes when its Departure completes", async () => {
  const { advance, checkIn, dashboard, post, scheduled, signIn } = setup();
  const owner = await signIn(OWNER);
  await env.DB.prepare(
    "INSERT INTO macs (id, account_id, signing_key, kind, name) VALUES ('other-phone', 1, 'other-key', 'phone', 'Spare')"
  ).run();
  expect((await checkIn(install)).status).toBe(200);
  expect((await checkIn(install, "other-phone", "other-key")).status).toBe(200);
  expect((await post(`${DASHBOARD}/account-departure`, { action: "start" }, owner)).status).toBe(303);
  expect((await checkIn(removal)).status).toBe(200);
  expect(appChanges(await (await dashboard(owner)).text()).match(/Paper Notes/g)).toHaveLength(2);
  advance(7 * 86_400);
  await scheduled();
  expect((await checkIn(removal)).status).toBe(401);
  const { results } = await env.DB.prepare("SELECT account_id, change_id FROM app_changes").all();
  expect(results).toEqual([{ account_id: 1, change_id: install.changeId }]);
});

it("does not mark a promptly sent App Change late when the Phone clock is slow", async () => {
  const { dashboard, request, signIn } = setup();
  const partner = await signIn(PARTNER);
  const phoneNow = NOW - 120;
  const body = JSON.stringify({ ...install, seenAt: new Date(phoneNow * 1000).toISOString() });

  const response = await request("/v1/app-change", {
    method: "POST",
    body,
    headers: {
      "X-Nightloch-Mac-Id": PHONE_ID,
      "X-Nightloch-Timestamp": String(phoneNow),
      "X-Nightloch-Signature": await signPayload(PHONE_KEY, phoneNow, body, PHONE_ID),
    },
  });

  expect(response.status).toBe(200);
  const changes = appChanges(await (await dashboard(partner)).text());
  expect(changes).toContain("Paper Notes");
  expect(changes).not.toContain("Reported late");
});

it("shows the precise event order of an install and removal in the same second", async () => {
  const { checkIn, dashboard, signIn } = setup();
  const partner = await signIn(PARTNER);
  const installedAt = "2026-12-15T15:09:59.100Z";
  const removedAt = "2026-12-15T15:09:59.900Z";

  expect((await checkIn({ ...install, changeId: "a-install", seenAt: installedAt })).status).toBe(200);
  expect((await checkIn({ ...removal, changeId: "z-remove", seenAt: removedAt })).status).toBe(200);

  const changes = appChanges(await (await dashboard(partner)).text());
  expect(Array.from(changes.matchAll(/datetime="([^"]+)"/g), (match) => match[1]))
    .toEqual([removedAt, installedAt]);
  expect(changes.indexOf("Removed")).toBeLessThan(changes.indexOf("Installed"));
});

it("requires app details for a live exact-time install", async () => {
  const { checkIn } = setup();
  const incomplete = {
    ...install,
    seenAt: new Date(NOW * 1000).toISOString(),
    app: { packageName: install.app.packageName },
  };

  expect((await checkIn(incomplete)).status).toBe(400);
});

it("rejects a Phone App Change with an impossible calendar date", async () => {
  const { checkIn, dashboard, signIn } = setup();
  const partner = await signIn(PARTNER);
  const response = await checkIn({ ...install, seenAt: "2026-11-31T15:00:00Z" });
  expect(response.status).toBe(400);
  expect(appChanges(await (await dashboard(partner)).text())).not.toContain("Paper Notes");
});

it("discloses which apps Partners see before a Monitored User enrolls a Phone", async () => {
  const { post, signIn } = setup();
  const monitoredUser = await signIn(OWNER);
  const response = await post(DASHBOARD + "/enrollment-code", {}, monitoredUser);
  expect(response.status).toBe(200);
  expect(await response.text()).toMatch(
    /App Changes[\s\S]*health, banking, and dating apps[\s\S]*<pre>/,
  );
});

it("accepts an App Change with additional trailing zeros in its ISO timestamp", async () => {
  const { checkIn, dashboard, signIn } = setup();
  const partner = await signIn(PARTNER);
  const result = await checkIn({ ...install, seenAt: "2026-12-15T15:09:59.123000Z" });

  expect(result.status).toBe(200);
  expect(appChanges(await (await dashboard(partner)).text()))
    .toContain('datetime="2026-12-15T15:09:59.123Z"');
});

it("records an App Change with a valid sub-millisecond observation timestamp", async () => {
  const { checkIn, dashboard, signIn } = setup();
  const partner = await signIn(PARTNER);

  const response = await checkIn({ ...install, seenAt: "2026-12-15T15:09:59.123456Z" });

  expect(response.status).toBe(200);
  expect(appChanges(await (await dashboard(partner)).text())).toContain("Paper Notes");
});

it("does not report Watched App installs as Dashboard-Only Delivery", async () => {
  const { scheduled, sent } = setup({ DASHBOARD_ONLY_SIGNALS: "" });
  await scheduled();
  await scheduled({ DASHBOARD_ONLY_SIGNALS: "protected_video,watched_app_install" });

  expect(sent).toHaveLength(1);
  const deliveryChange = sent[0].text.match(
    /Signals recorded on the dashboard but no longer emailed changed:\n  old: [^\n]*\n  new: ([^\n]+)/,
  );
  expect(deliveryChange?.[1]).toBe("protected_video");
});

it("associates a queued exact removal after an install in the same millisecond", async () => {
  const { checkIn, dashboard, signIn } = setup();
  const partner = await signIn(PARTNER);
  expect((await checkIn({
    ...removal,
    changeId: "remove-queued",
    seenAt: "2026-12-15T15:09:59.123900Z",
  })).status).toBe(200);
  expect((await checkIn(browserInstall("install-queued", "15:09:59.123100"))).status).toBe(200);

  const [episode] = watchedRows(await (await dashboard(partner)).text());
  expect(episode).toContain("Removed <time");
  expect(episode).toContain("We talked about this");
});

it("attaches a package-only removal received before its install at the same discovery time", async () => {
  const { checkIn, dashboard, sent, signIn } = setup({ WATCHED_APP_PACKAGES: "example.watched" });
  const partner = await signIn(PARTNER);
  const discovered = {
    ...packageOnlyRemoval,
    app: { packageName: "example.watched" },
    seenAt: "2026-12-15T15:10:00Z",
  };
  expect((await checkIn({ ...discovered, changeId: "found-remove" })).status).toBe(200);
  expect((await checkIn({ ...discovered, changeId: "found-install", action: "install" })).status).toBe(200);
  expect(sent).toHaveLength(1);
  expect(sent[0].text).toContain("The exact install time is unknown.");
  const [row] = watchedRows(await (await dashboard(partner)).text());
  expect(row).toContain("Removal found");
  expect(row).toContain("We talked about this");
});

it("identifies the originating Phone in Alerts when Phones share a name", async () => {
  const { checkIn, post, request, sent, signIn } = setup();
  const owner = await signIn(OWNER);
  const codeResponse = await post(`${DASHBOARD}/enrollment-code`, {}, owner);
  expect(codeResponse.status).toBe(200);
  const code = (await codeResponse.text()).match(/<pre>([a-f0-9]{64})<\/pre>/)![1];
  const enrolled = await request("/v1/enroll", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, macName: "Pocket", kind: "phone" }),
  });
  expect(enrolled.status).toBe(201);
  const { macId, signingKey } = await enrolled.json() as { macId: string, signingKey: string };
  const change = browserInstall("same-app", "15:10:00");
  expect((await checkIn(change)).status).toBe(200);
  expect((await checkIn(change, macId, signingKey)).status).toBe(200);
  const alerts = sent.filter((message) => message.text.startsWith("Watched App "));
  expect(alerts).toHaveLength(2);
  expect(alerts[0].text).toContain(`Pocket (${PHONE_ID})`);
  expect(alerts[1].text).toContain(`Pocket (${macId})`);
});

it("lets a Partner mark an install first reported after the Dashboard window", async () => {
  const { advance, checkIn, dashboard, sent, signIn } = setup();
  advance(15 * 86_400);
  const partner = await signIn(PARTNER);
  const late = browserInstall("older-backlog", "15:10:00");
  expect((await checkIn(late)).status).toBe(200);
  expect((await checkIn(late)).status).toBe(200);
  expect(sent).toHaveLength(1);
  expect(sent[0].text).toMatch(/Dec 15, 2026, 10:10 AM EST[\s\S]*Reported late/);
  const rows = watchedRows(await (await dashboard(partner)).text());
  expect(rows).toHaveLength(1);
  expect(rows[0]).toContain("We talked about this");
});

it("includes App Changes accepted while sending the prior weekly Report", async () => {
  const reportAt = Date.parse("2026-12-21T01:00:00Z") / 1000;
  const session = setup({}, async (message) => {
    if (message.subject !== "Weekly Accountability Report (2026-12-20)") return;
    const seenAt = "2026-12-21T00:30:00Z";
    expect((await session.checkIn({ ...install, seenAt, changeId: "during-report-notes" })).status).toBe(200);
    expect((await session.checkIn({ ...browserInstall("during-report-browser", "00:30:00"), seenAt })).status).toBe(200);
  });
  session.advance(reportAt - NOW);
  await session.scheduled();
  session.advance(7 * 86_400);
  await session.scheduled();
  const reports = session.sent.filter(({ subject }) => subject.startsWith("Weekly Accountability Report"));
  expect(reports).toHaveLength(2);
  expect(reports[1].text).toMatch(/Example Browser[\s\S]*1 other App Change/);
});

it("labels the discovery time on the Watched App Episode itself", async () => {
  const { checkIn, dashboard, sent, signIn } = setup();
  const partner = await signIn(PARTNER);
  expect((await checkIn({ ...browserInstall("found-browser", "15:10:00"), timeExact: false })).status).toBe(200);
  expect(sent[0].text).toContain("The exact install time is unknown.");
  const [episode] = watchedRows(await (await dashboard(partner)).text());
  expect(episode).toContain("Exact time unknown");
});
