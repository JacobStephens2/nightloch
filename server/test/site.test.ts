import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Clock, EmailMessage, Env, MailSender } from "../src/types";
import { createWorker } from "../src/worker";

const T0 = Math.floor(Date.parse("2026-12-15T17:00:00Z") / 1000);
const OWNER = "monitored@example.com";

class FakeClock implements Clock {
  constructor(private epochSeconds: number) {}
  now(): Date {
    return new Date(this.epochSeconds * 1000);
  }
  advanceSeconds(delta: number): void {
    this.epochSeconds += delta;
  }
}

class FakeMailSender implements MailSender {
  public readonly sent: EmailMessage[] = [];
  public failNext = false;
  async send(message: EmailMessage): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("Resend API error 500");
    }
    this.sent.push(message);
  }
}

function workerEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: env.DB,
    HMAC_SECRET: env.HMAC_SECRET,
    RESEND_API_KEY: env.RESEND_API_KEY,
    MONITORED_USER_EMAIL: env.MONITORED_USER_EMAIL,
    FROM_EMAIL: env.FROM_EMAIL,
    ...overrides,
  };
}

function setup(releaseFetcher?: typeof fetch) {
  const clock = new FakeClock(T0);
  const mail = new FakeMailSender();
  const worker = createWorker({ clock, mailSender: mail, releaseFetcher });
  const refreshReleases = () => worker.scheduled({ cron: "0 * * * *" } as ScheduledController, workerEnv());
  const get = (url: string, envOverrides: Partial<Env> = {}) =>
    worker.fetch(new Request(url, { redirect: "manual" }), workerEnv(envOverrides));
  const head = (url: string) => worker.fetch(new Request(url, { method: "HEAD" }), workerEnv());
  const request = (fields: Record<string, string>, envOverrides: Partial<Env> = {}) =>
    worker.fetch(
      new Request("https://nightloch.com/request-access", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
        redirect: "manual",
      }),
      workerEnv(envOverrides)
    );
  return { clock, get, head, mail, request, refreshReleases };
}

async function textAt(response: Response, selector: string): Promise<string> {
  let text = "";
  await new HTMLRewriter().on(selector, {
    text(chunk) {
      text += chunk.text;
    },
  }).transform(response).text();
  return text.trim();
}

describe("nightloch.com", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await env.DB.exec("DELETE FROM access_requests; DELETE FROM sent_emails; DELETE FROM latest_release; DELETE FROM latest_phone_release;");
  });

  it("shows the Nightloch page with a sign-in link in the header and free signup and manual overflow", async () => {
    const { get } = setup();
    const res = await get("https://nightloch.com/");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    const html = await res.text();
    expect(html).toMatch(/<header[\s\S]*href="https:\/\/app\.nightloch\.com\/login"[\s\S]*<\/header>/);
    expect(html).toContain('href="https://app.nightloch.com/signup"');
    expect(html).toContain("Join the free beta");
    expect(html).toContain("The Mac beta is free");
    expect(html).toContain("10 people can join on their own in any seven days");
    expect(html).not.toContain("Accounts are set up by request");
    expect(html).toContain('action="/request-access"');
    expect(html).toContain("https://github.com/JacobStephens2/nightloch");
  });

  it("serves the privacy page linked from the footer and Access Request form", async () => {
    const { get } = setup();
    const privacy = await get("https://nightloch.com/privacy");
    expect(privacy.status).toBe(200);
    expect(privacy.headers.get("Content-Type")).toContain("text/html");
    expect(await textAt(privacy, "main h1")).toBe("Privacy");

    const home = await get("https://nightloch.com/");
    expect(await textAt(home.clone(), 'footer a[href="/privacy"]')).toBe("Privacy");
    expect(await textAt(home, 'form[action="/request-access"] a[href="/privacy"]')).toBe("Privacy");
  });

  it("shows what a Partner receives and pictures the idea, with text alternatives", async () => {
    const { get } = setup();
    const html = await (await get("https://nightloch.com/")).text();
    expect(html).toContain('aria-label="An example Alert email a Partner receives"');
    expect(html).toContain("Partners never see the screen");
    const diagrams = html.match(/<svg[^>]*role="img"[^>]*aria-label="[^"]+"/g) ?? [];
    expect(diagrams).toHaveLength(2);
    expect(html).not.toMatch(/<svg[\s\S]*?<script/);
  });

  it("links to the newest published Mac installer even when Android Releases occupy the first page", async () => {
    const macReleasePage = "https://api.github.com/repositories/123/releases?per_page=100&page=2";
    const android = {
      tag_name: "android-v2.1.0", draft: false, prerelease: false, published_at: "2026-12-01T00:00:00Z",
      assets: [{ name: "Nightloch.apk", state: "uploaded" }],
    };
    const { get, refreshReleases } = setup(async (input) => {
      if (String(input).endsWith("/latest")) return Response.json(android);
      if (String(input) === macReleasePage) return Response.json([
        { tag_name: "v1.1.0", draft: false, prerelease: false, published_at: "2026-10-01T00:00:00Z", assets: [{ name: "Nightloch.pkg", state: "uploaded" }] },
        { tag_name: "v2.0.0", draft: false, prerelease: true, published_at: "2026-12-15T00:00:00Z" },
        { tag_name: "v1.2.0", draft: false, prerelease: false, published_at: "2026-11-01T00:00:00Z", assets: [{ name: "Nightloch.pkg", state: "uploaded" }] },
        { tag_name: "v9.0.0", draft: false, prerelease: false, published_at: "2026-12-15T12:00:00Z", assets: [] },
      ]);
      return Response.json([android], { headers: { Link: `<${macReleasePage}>; rel="next", <${macReleasePage}>; rel="last"` } });
    });
    expect(await (await get("https://nightloch.com/")).text()).not.toContain("/releases/");

    await refreshReleases();
    expect(
      await textAt(await get("https://nightloch.com/"), 'a[href="https://github.com/JacobStephens2/nightloch/releases/download/v1.2.0/Nightloch.pkg"]')
    ).toBe("Download Nightloch 1.2.0 for Mac");
  });

  it("says how to get started, in order: create an account, invite a Partner, install on the Mac", async () => {
    const { get } = setup();
    const html = await (await get("https://nightloch.com/")).text();
    const start = html.slice(html.indexOf('id="start"'), html.indexOf('id="questions"'));
    const steps = [...start.matchAll(/<h3>([^<]+)<\/h3>/g)].map((m) => m[1]);
    expect(steps).toEqual(["Create your account", "Invite a partner", "Install on your Mac"]);
  });

  it("promises an email only for checks that send one", async () => {
    const { get } = setup();
    const page = async (DASHBOARD_ONLY_SIGNALS: string) => (await get("https://nightloch.com/", { DASHBOARD_ONLY_SIGNALS })).text();
    const tuned = await page("tor_relay_connection,capture_hidden_window");
    expect(tuned).toContain("Tor running on the Mac is emailed.");
    expect(tuned).toContain("A connection to a Tor relay shows on the dashboard.");
    expect(tuned).toContain("A window that opts out of screenshots shows on the dashboard.");
    expect(tuned).toContain("Some checks only show on the dashboard");
    const all = await page("");
    expect(all).toContain("A connection to a Tor relay is emailed.");
    expect(all).not.toContain("Some checks only show on the dashboard");
  });

  it("says the Android app is in testing, without offering it for download", async () => {
    const { get, refreshReleases } = setup(async () => Response.json([
      { tag_name: "v1.2.0", draft: false, prerelease: false, published_at: "2026-11-01T00:00:00Z", assets: [{ name: "Nightloch.pkg", state: "uploaded" }] },
      { tag_name: "android-v0.1.0", draft: false, prerelease: false, published_at: "2026-12-01T00:00:00Z", assets: [{ name: "Nightloch.apk", state: "uploaded" }] },
    ]));
    await refreshReleases();
    const html = await (await get("https://nightloch.com/")).text();
    expect(html).toContain("An Android app is in early testing.");
    expect(html).toContain("isn't offered to new accounts yet");
    expect(html).not.toContain("android-v0.1.0");
  });

  it("tells search engines what each page is, and which pages to leave out", async () => {
    const { get, request, refreshReleases } = setup(async () => Response.json([
      { tag_name: "v1.2.0", draft: false, prerelease: false, published_at: "2026-11-01T00:00:00Z", assets: [{ name: "Nightloch.pkg", state: "uploaded" }] },
    ]));
    await refreshReleases();
    const sitemap = await get("https://nightloch.com/sitemap.xml");
    expect(sitemap.headers.get("Content-Type")).toContain("application/xml");
    const listed = [...(await sitemap.text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    expect(listed).toEqual(["https://nightloch.com/", "https://nightloch.com/privacy"]);
    const descriptions = new Set<string>();
    for (const url of listed) {
      const html = await (await get(url)).text();
      expect(html).toContain(`<link rel="canonical" href="${url}">`);
      expect(html).toContain(`<meta property="og:url" content="${url}">`);
      expect(html).not.toContain("noindex");
      const description = html.match(/<meta name="description" content="([^"]+)">/)![1];
      expect(description.length).toBeLessThanOrEqual(160);
      descriptions.add(description);
    }
    expect(descriptions.size).toBe(listed.length);

    const robots = await get("https://nightloch.com/robots.txt");
    expect(await robots.text()).toContain("Sitemap: https://nightloch.com/sitemap.xml");

    const home = await (await get("https://nightloch.com/")).text();
    const data = JSON.parse(home.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)![1]);
    expect(data["@graph"][1]).toMatchObject({ "@type": "SoftwareApplication", name: "Nightloch", softwareVersion: "1.2.0" });

    for (const page of [await get("https://nightloch.com/nothing-here"), await request({ name: "", email: "" }), await request({ name: "Robin", email: "robin@example.org" })]) {
      expect(await page.text()).toContain('<meta name="robots" content="noindex">');
    }
  });

  it("answers a request for headers alone as it would the page, and serves its icon", async () => {
    const { get, head } = setup();
    for (const [path, status] of [["/", 200], ["/privacy", 200], ["/sitemap.xml", 200], ["/login", 404]] as const) {
      const response = await head(`https://nightloch.com${path}`);
      expect(response.status).toBe(status);
      expect(await response.text()).toBe("");
    }
    const home = await get("https://nightloch.com/");
    expect(home.headers.get("Content-Security-Policy")).toContain("img-src 'self'");
    const icon = (await home.text()).match(/<link rel="icon"[^>]*href="([^"]+)"/)![1];
    expect((await get(`https://nightloch.com${icon}`)).headers.get("Content-Type")).toBe("image/svg+xml");
  });

  it("sends www to the bare domain", async () => {
    const { get } = setup();
    const res = await get("https://www.nightloch.com/anything");
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe("https://nightloch.com/");
  });

  it("emails the owner an access request they can reply to, and thanks the visitor", async () => {
    const { mail, request } = setup();
    const res = await request({ name: "Robin", email: " Robin@Example.org ", note: "I use a Mac with EverAccountable." });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Thanks");
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].to).toEqual([OWNER]);
    expect(mail.sent[0].cc).toEqual([]);
    expect(mail.sent[0].reply_to).toEqual(["robin@example.org"]);
    expect(mail.sent[0].subject).toContain("Robin");
    expect(mail.sent[0].text).toContain("robin@example.org");
    expect(mail.sent[0].text).toContain("I use a Mac with EverAccountable.");
  });

  it("refuses a request without a name or a valid email", async () => {
    const { mail, request } = setup();
    expect((await request({ name: "", email: "robin@example.org" })).status).toBe(400);
    expect((await request({ name: "Robin", email: "not-an-email" })).status).toBe(400);
    expect(mail.sent).toHaveLength(0);
  });

  it("quietly drops a request that fills the hidden field bots fill", async () => {
    const { mail, request } = setup();
    const res = await request({ name: "Bot", email: "bot@example.org", website: "http://spam.example" });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Thanks");
    expect(mail.sent).toHaveLength(0);
  });

  it("emails at most 20 requests a day, one per address, and says so when it won't", async () => {
    const { clock, mail, request } = setup();
    await request({ name: "Robin", email: "robin@example.org" });
    const again = await request({ name: "Robin", email: "robin@example.org" });
    expect(await again.text()).toContain("already have your request");
    expect(mail.sent).toHaveLength(1);
    for (let i = 0; i < 19; i++) await request({ name: `R${i}`, email: `r${i}@example.org` });
    expect(mail.sent).toHaveLength(20);
    const full = await request({ name: "Late", email: "late@example.org" });
    expect(full.status).toBe(429);
    expect(await full.text()).toContain("try again tomorrow");
    expect(mail.sent).toHaveLength(20);
    clock.advanceSeconds(86_400 + 1);
    await request({ name: "Robin", email: "robin@example.org" });
    expect(mail.sent).toHaveLength(21);
  });

  it("keeps the requester's details out of the Email History Partners can read", async () => {
    const { request } = setup();
    await request({ name: "Robin", email: "robin@example.org", note: "private note" });
    const row = await env.DB.prepare("SELECT subject, text FROM sent_emails").first<{ subject: string; text: string }>();
    expect(row!.subject).toBe("Nightloch access request");
    expect(JSON.stringify(row)).not.toMatch(/Robin|robin@example\.org|private note/);
  });

  it("tells the visitor when the request couldn't be sent, and lets them try again", async () => {
    const { mail, request } = setup();
    mail.failNext = true;
    const failed = await request({ name: "Robin", email: "robin@example.org", note: "hello" });
    expect(failed.status).toBe(503);
    expect(await failed.text()).toContain("hello");
    expect((await request({ name: "Robin", email: "robin@example.org" })).status).toBe(200);
    expect(mail.sent).toHaveLength(1);

    // No Operator address set, and no Monitored User on Account #1 to fall back to.
    await env.DB.exec("UPDATE accounts SET monitored_user_email = ''");
    const noOwner = await request({ name: "Pat", email: "pat@example.org" }, { MONITORED_USER_EMAIL: "" });
    expect(noOwner.status).toBe(503);
  });

  it("sends Access Requests to the Operator when one is set", async () => {
    const { mail, request } = setup();
    await request({ name: "Robin", email: "robin@example.org" }, { OPERATOR_EMAIL: "Operator@Example.net " });
    expect(mail.sent.map((m) => m.to)).toEqual([["operator@example.net"]]);
  });

  it("strips control characters from the name before it reaches the subject", async () => {
    const { mail, request } = setup();
    await request({ name: "Robin\r\nBcc: x@example.org", email: "robin@example.org" });
    expect(mail.sent[0].subject).not.toMatch(/[\r\n]/);
  });

  it("serves none of the app on nightloch.com, and the app is unchanged", async () => {
    const { get } = setup();
    expect((await get("https://nightloch.com/dashboard")).status).toBe(404);
    expect((await get("https://nightloch.com/login")).status).toBe(404);
    expect((await get("https://nightloch.com/health")).status).toBe(404);
    const app = await get("https://app.nightloch.com/");
    expect(app.status).toBe(303);
    expect(app.headers.get("Location")).toBe("/dashboard");
  });
});
