import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { pbkdf2Sync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright";

const project = fileURLToPath(new URL("../", import.meta.url));
const { values } = parseArgs({ options: { assembly: { type: "string" }, shots: { type: "string" } } });
const assembly = path.resolve(values.assembly ?? path.join(project, "bin/Release/net8.0/BlotterSync.dll"));
const webRoot = path.join(project, "wwwroot");
const shots = values.shots && path.resolve(values.shots);
const viewports = [
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
  { width: 768, height: 1024 },
  { width: 390, height: 844 },
  { width: 320, height: 720 },
];

async function findServer(child, readLog) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    const address = readLog().match(/Now listening on: (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (address) {
      const response = await fetch(address + "/api/emergency-hotlines", { signal: AbortSignal.timeout(5000) });
      assert.ok(response.ok && (await response.json()).demo === true, "Layout checks require the isolated demo API.");
      return address;
    }
    await delay(100);
  }
  throw new Error("The isolated .NET layout fixture did not start.\n" + readLog());
}

function seedAdmin(database) {
  const username = "layout.admin";
  const password = randomBytes(24).toString("base64url");
  const salt = randomBytes(16);
  // ASP.NET Core Identity V3 uses this header followed by the salt and derived key.
  const header = Buffer.alloc(13);
  header[0] = 1;
  header.writeUInt32BE(2, 1);
  header.writeUInt32BE(100000, 5);
  header.writeUInt32BE(salt.length, 9);
  const hash = Buffer.concat([header, salt, pbkdf2Sync(password, salt, 100000, 32, "sha512")]).toString("base64");
  const db = new DatabaseSync(database);
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM Officers").get().count, 1);
    db.prepare("INSERT INTO Officers (BadgeNumber, FirstName, LastName, Username, PasswordHash, Role, ActiveStatus) VALUES (?, ?, ?, ?, ?, ?, 1)")
      .run("LAYOUT-ADMIN", "Layout", "Administrator", username, hash, "Admin");
  } finally {
    db.close();
  }
  return { username, password };
}

function seedTrendRecords(database) {
  const db = new DatabaseSync(database);
  try {
    const insertCategory = db.prepare("INSERT INTO Categories (Name, SeverityLevel) VALUES (?, 1)");
    const categoryId = Number(insertCategory.run("Trend test category").lastInsertRowid);
    insertCategory.run("Empty trend category");
    const { OfficerId: officerId } = db.prepare("SELECT OfficerId FROM Officers WHERE Username = ?").get("layout.admin");
    const day = 86400000;
    const offset = 8 * 3600000;
    const midnight = Math.floor((Date.now() + offset) / day) * day - offset;
    const insert = db.prepare(`
      INSERT INTO BlotterRecords (TrackingNumber, CategoryId, DeskOfficerId, IncidentDate, Location, Status, Narrative)
      VALUES (?, ?, ?, ?, 'Fixture location', ?, 'Fixture narrative')
    `);
    const records = [
      ["current-start", midnight - 7 * day, "Pending"],
      ["current-end", midnight - 1, "Resolved"],
      ["previous-start", midnight - 14 * day, "Resolved"],
      ["previous-end", midnight - 7 * day - 1, "Pending"],
      ["too-old", midnight - 14 * day - 1, "Pending"],
      ["today", midnight, "Pending"],
      ["archived", midnight - 6 * day, "Archived"],
    ];
    for (const [name, date, status] of records) {
      const timestamp = new Date(date).toISOString().slice(0, -1).replace("T", " ");
      insert.run("TREND-" + name, categoryId, officerId, timestamp, status);
    }
    return categoryId;
  } finally {
    db.close();
  }
}

async function checkTrendApi(base, admin, categoryId) {
  const path = base + "/api/staff/incident-trends";
  assert.equal((await fetch(path)).status, 401);
  const officer = await fetch(base + "/api/Auth/Demo", { method: "POST" });
  const officerHeaders = { Authorization: "Bearer " + (await officer.json()).token };
  assert.equal((await fetch(path, { headers: officerHeaders })).status, 403);
  const login = await fetch(base + "/api/Auth/Login", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(admin),
  });
  assert.ok(login.ok, "The administrator could not sign in for the trend API checks.");
  const headers = { Authorization: "Bearer " + (await login.json()).token };
  const response = await fetch(path + "?days=7&categoryId=" + categoryId, { headers });
  assert.ok(response.ok, "The filtered trend request failed.");
  assert.match(response.headers.get("Cache-Control"), /no-store/);
  const trends = await response.json();
  assert.equal(trends.current.total, 2);
  assert.equal(trends.previous.total, 2);
  assert.deepEqual(trends.buckets.map(bucket => bucket.count), [1, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(trends.categories, [{ id: categoryId, name: "Trend test category", count: 2 }]);
  assert.deepEqual(trends.statuses, [{ name: "Pending", count: 1 }, { name: "Resolved", count: 1 }]);
  assert.doesNotMatch(JSON.stringify(trends), /Fixture narrative|Fixture location|TREND-/);
  assert.equal((await fetch(path + "?days=365", { headers })).status, 400);
  assert.equal((await fetch(path + "?categoryId=0", { headers })).status, 400);
  console.log("PASS incident trends API");
}

async function visible(locator, context) {
  try {
    await locator.waitFor({ state: "visible", timeout: 6000 });
  } catch (error) {
    throw new Error(context, { cause: error });
  }
}

async function noHorizontalOverflow(page, label) {
  const result = await page.evaluate(() => {
    const root = document.documentElement;
    const offenders = Array.from(document.querySelectorAll("main *, .topbar *")).filter(element => {
      if (element.closest(".table-wrap") || element.getClientRects().length === 0) return false;
      const bounds = element.getBoundingClientRect();
      return bounds.left < -1 || bounds.right > root.clientWidth + 1;
    }).slice(0, 8).map(element => element.className || element.tagName);
    return { content: root.scrollWidth, viewport: root.clientWidth, offenders };
  });
  assert.ok(result.content <= result.viewport + 1,
    label + ": page width " + result.content + " exceeds viewport " + result.viewport + ". " + result.offenders.join(", "));
}

function heading(page, name, level = 1) {
  return page.getByRole("heading", { name, exact: true, level });
}

async function workspace(page, base, mobile) {
  await page.goto(base + "/workspace.html");
  await page.getByRole("button", { name: "Explore the demo workspace", exact: true }).click();
  await visible(heading(page, "Incident overview"), "The signed-in workspace did not render.");
  await noHorizontalOverflow(page, "Incident overview");
  const menu = page.getByRole("button", { name: "Toggle navigation" });
  if (mobile) {
    await visible(menu, "The mobile navigation toggle is missing.");
    await menu.click();
    assert.equal(await menu.getAttribute("aria-expanded"), "true", "Mobile navigation did not open.");
  } else {
    assert.equal(await menu.isVisible(), false, "Desktop unexpectedly shows the mobile navigation toggle.");
  }
  await page.getByRole("button", { name: /^Incident register\b/ }).click();
  await visible(heading(page, "Incident register"), "The incident register did not open.");
  if (mobile) assert.equal(await menu.getAttribute("aria-expanded"), "false", "Mobile navigation did not close after choosing a page.");
  const search = page.getByRole("searchbox", { name: "Search incidents" });
  await search.fill("black wallet");
  await page.getByRole("button", { name: "Lost and Found", exact: true }).click();
  await visible(heading(page, "Incident detail", 2), "Filtered incident detail did not open.");
  await visible(page.getByRole("button", { name: "Prepare incident brief" }), "Incident brief action is missing.");
  await noHorizontalOverflow(page, "Incident detail");
  if (mobile) await menu.click();
  await page.getByRole("button", { name: "Connections", exact: true }).click();
  await visible(heading(page, "SQLite local database", 3), "The demo Connections panel did not render.");
  await noHorizontalOverflow(page, "Connections");
  await page.goto(base + "/workspace.html");
  await visible(heading(page, "Incident overview"), "The restored workspace did not render.");
}

async function dashboard(page, base, mobile, admin) {
  await page.goto(base + "/dashboard.html");
  await visible(heading(page, "Staff sign-in"), "The unsigned dashboard did not route to staff sign-in.");
  await page.getByLabel("Username", { exact: true }).fill(admin.username);
  await page.getByLabel("Password", { exact: true }).fill(admin.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await visible(heading(page, "Incident overview"), "The administrator could not sign in.");
  await page.goto(base + "/dashboard.html");
  await visible(heading(page, "Incident management", 2), "The admin incident register did not render.");
  if (mobile) {
    const cards = page.getByRole("list", { name: "Incident records" });
    await visible(cards, "Mobile administrator records should appear as readable cards.");
    const boundary = cards.getByRole("listitem").filter({ hasText: "Purok 3, Malanday" });
    await boundary.getByText("Incident narrative", { exact: true }).click();
    await visible(boundary.getByText(/The property boundaries have not been verified/),
      "An expanded mobile record did not show its narrative.");
  } else {
    await visible(page.getByRole("table"), "Desktop administrator records should appear in a table.");
  }
  await noHorizontalOverflow(page, "Administrator dashboard");
  await page.getByRole("button", { name: "Encode new blotter" }).click();
  await visible(page.getByRole("dialog", { name: "Encode digital blotter" }), "Encode dialog did not open.");
  await noHorizontalOverflow(page, "Encode dialog");
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("button", { name: "Reports", exact: true }).click();
  await visible(page.getByRole("button", { name: "Export blotter CSV" }), "Administrator export action is missing.");
  await noHorizontalOverflow(page, "Administrator reports");
  await page.getByRole("button", { name: "Notifications", exact: true }).click();
  await visible(heading(page, "Safety advisories", 2), "The administrator advisory editor did not render.");
  await visible(page.getByRole("button", { name: "Save draft" }), "The advisory draft action is missing.");
  await noHorizontalOverflow(page, "Administrator advisories");
  await page.getByRole("button", { name: "Digital blotter", exact: true }).click();
  await visible(heading(page, "Incident management", 2), "The dashboard did not return to the register.");
  await page.getByRole("button", { name: "Incident trends", exact: true }).click();
  await visible(heading(page, "Incidents by week", 3), "The weekly trends chart did not load.");
  await noHorizontalOverflow(page, "Weekly incident trends");
  await page.getByLabel("Reporting period").selectOption("7");
  await page.getByLabel("Incident category").selectOption({ label: "Empty trend category" });
  await visible(page.getByText("No incidents match this period and category."), "The trends empty state did not render.");
  await page.getByLabel("Incident category").selectOption({ label: "Trend test category" });
  await visible(heading(page, "Incidents by day", 3), "The daily trends chart did not load.");
  await visible(page.getByText("2 recorded incidents in the selected period."), "The category filter did not update the totals.");
  await visible(heading(page, "Current case status", 3), "The case status breakdown did not render.");
  await noHorizontalOverflow(page, "Daily incident trends");
}

async function kiosk(page, base) {
  await page.goto(base + "/kiosk.html");
  await visible(heading(page, "Barangay Malanday public safety kiosk"), "The kiosk did not render.");
  const hotlines = page.getByRole("link", { name: /^Call Demo/ });
  await visible(hotlines.first(), "Demo hotline contacts did not load.");
  assert.equal(await hotlines.count(), 4, "The kiosk did not render all four demo contacts.");
  for (const link of await hotlines.all()) assert.match(await link.getAttribute("href"), /^tel:\+120255501\d\d$/);
  await visible(page.getByText("No active safety advisories.", { exact: true }), "The advisory empty state did not appear.");
  await visible(page.getByRole("combobox", { name: "Reporting period", exact: true }), "The demo public analytics controls did not render.");
  await visible(page.getByRole("table", { name: "Published counts for the selected period" }), "The published analytics table did not render.");
  await noHorizontalOverflow(page, "Public kiosk");
}

async function check(browser, base, viewport, route, run) {
  const mobile = viewport.width <= 700;
  const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile, reducedMotion: "reduce" });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", response => {
    if (response.status() >= 400 && new URL(response.url()).pathname.startsWith("/react/")) {
      errors.push("Frontend asset failed: " + response.status() + " " + response.url());
    }
  });
  const name = route + "-" + viewport.width + "x" + viewport.height;
  try {
    await run(page, base, mobile);
    assert.deepEqual(errors, [], "Browser or asset errors");
    console.log("PASS " + name);
    return true;
  } catch (error) {
    console.error("FAIL " + name + ": " + error.message);
    if (error.cause) console.error(error.cause.message);
    return false;
  } finally {
    try {
      if (shots) {
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: path.join(shots, name + ".png"), fullPage: true });
      }
    } finally {
      await context.close();
    }
  }
}

await access(assembly).catch(() => { throw new Error("Build the .NET 8 app first or pass --assembly: " + assembly); });
if (shots) await mkdir(shots, { recursive: true });
const fixture = await mkdtemp(path.join(tmpdir(), "blottersync-layout-"));
const database = path.join(fixture, "layout.db");
const env = {
  ...process.env, ASPNETCORE_ENVIRONMENT: "Development", DOTNET_ENVIRONMENT: "Development",
  DatabaseProvider: "SQLite", Database__EnsureCreated: "true", Demo__Enabled: "true",
  ConnectionStrings__LocalConnection: "Data Source=" + database,
  Jwt__Key: randomBytes(48).toString("base64"), Jwt__Issuer: "BlotterSyncLayout", Jwt__Audience: "LayoutFixture",
  AI__Provider: "local", AI__ApiKey: "",
  Logging__LogLevel__Default: "Warning",
  "Logging__LogLevel__Microsoft.Hosting.Lifetime": "Information",
};
const server = spawn("dotnet", [assembly, "--urls", "http://127.0.0.1:0", "--webroot", webRoot], { cwd: fixture, env, windowsHide: true });
let log = "", launchError;
server.on("error", error => { launchError = error; log += "\n" + error.message; });
for (const stream of [server.stdout, server.stderr]) {
  stream.setEncoding("utf8").on("data", chunk => { log = (log + chunk).slice(-10000); });
}
let browser;
try {
  const base = await findServer(server, () => log);
  const admin = seedAdmin(database);
  const trendCategory = seedTrendRecords(database);
  await checkTrendApi(base, admin, trendCategory);
  browser = await chromium.launch({ executablePath: process.env.LAYOUT_BROWSER_PATH });
  const checks = [["workspace", workspace], ["dashboard", (page, url, mobile) => dashboard(page, url, mobile, admin)], ["kiosk", kiosk]];
  let passed = 0;
  const total = viewports.length * checks.length;
  for (const viewport of viewports) {
    for (const [route, run] of checks) {
      if (await check(browser, base, viewport, route, run)) passed++;
    }
  }
  console.log(passed + "/" + total + " layout checks passed.");
  if (passed !== total) process.exitCode = 1;
} finally {
  try {
    await browser?.close();
  } finally {
    if (!launchError && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, "exit");
      server.kill();
      await exited;
    }
    await rm(fixture, { recursive: true, force: true, maxRetries: 3 });
  }
}
