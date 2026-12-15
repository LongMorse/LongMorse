import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import AxeBuilder from "@axe-core/playwright";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";

function findRepoRoot(): string {
  let cur = process.cwd();
  while (!fs.existsSync(path.join(cur, "go.mod"))) {
    const parent = path.dirname(cur);
    if (parent === cur) throw new Error("Could not locate repo root (go.mod)");
    cur = parent;
  }
  return cur;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Unexpected net address"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(url: string, deadlineMs = 15000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < deadlineMs) {
    try {
      const res = await fetch(`${url}/healthz`);
      if (res.ok) return;
    } catch {
      // Server still starting.
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}/healthz`);
}

let tmpDir: string;
let mockPluginServer: http.Server;
let mockPluginUrl: string;
let coreProc: ChildProcessWithoutNullStreams;
let coreUrl: string;
let browser: Browser;
let context: BrowserContext;
let page: Page;

before(async () => {
  const repoRoot = findRepoRoot();
  execFileSync("npm", ["run", "build"], { cwd: repoRoot, stdio: "inherit" });

  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "longmorse-e2e-"));
  const binPath = path.join(tmpDir, "longmorse");
  execFileSync(
    "go",
    ["build", "-o", binPath, "./cmd/longmorse"],
    {
      cwd: repoRoot,
      env: { ...process.env, CGO_ENABLED: "0" },
      stdio: "inherit",
    },
  );

  // Start schema-valid mock server plugin.
  const workerBody = `self.onmessage = () => {};`;
  const workerHash = crypto.createHash("sha256").update(workerBody).digest("hex");

  mockPluginServer = http.createServer((req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];
    if (urlPath === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (urlPath === "/v1/manifest") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          apiVersion: 1,
          id: "demo-lib",
          version: "1.0.0",
          displayName: "Demo Library",
          minCoreDocumentSchemaVersion: 1,
          maxCoreDocumentSchemaVersion: 1,
          requiresAuthenticatedUser: false,
          capabilities: {
            browse: true,
            search: true,
            localExtensions: [".txt"],
            userCleanup: true,
          },
          clientPlugin: {
            entry: "/v1/client/worker.js",
            sha256: workerHash,
            assets: ["/v1/client/worker.js"],
          },
        }),
      );
      return;
    }
    if (urlPath === "/v1/browse" || urlPath === "/v1/search") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          nodes: [
            {
              id: "unit-1",
              kind: "unit",
              title: "Chapter One",
              workId: "work-1",
              workTitle: "Offline Classics",
              language: "en",
              role: "bodymatter",
              contentType: "application/vnd.longmorse.doc+json",
              byteSizeEstimate: 512,
              downloadable: true,
            },
          ],
        }),
      );
      return;
    }
    if (urlPath?.startsWith("/v1/content/")) {
      res.writeHead(200, { "Content-Type": "application/vnd.longmorse.doc+json" });
      res.end(
        JSON.stringify({
          schemaVersion: 1,
          pluginId: "demo-lib",
          unitId: "unit-1",
          parserVersion: 1,
          language: "en",
          title: "Chapter One",
          role: "bodymatter",
          blocks: [
            {
              blockId: "b1",
              kind: "prose",
              runs: [
                {
                  kind: "text",
                  text: "Hello offline Playwright world. Second sentence for seeking.",
                },
              ],
            },
          ],
          warnings: [],
        }),
      );
      return;
    }
    if (urlPath === "/v1/client/worker.js") {
      res.writeHead(200, { "Content-Type": "application/javascript" });
      res.end(workerBody);
      return;
    }
    if (req.method === "DELETE" && urlPath?.startsWith("/v1/users/")) {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => mockPluginServer.listen(0, "127.0.0.1", resolve));
  const pluginAddr = mockPluginServer.address();
  if (!pluginAddr || typeof pluginAddr === "string") {
    throw new Error("Invalid mock plugin address");
  }
  mockPluginUrl = `http://127.0.0.1:${pluginAddr.port}`;

  const dbPath = path.join(tmpDir, "e2e.db");
  const pluginsFile = path.join(tmpDir, "plugins.json");
  fs.writeFileSync(
    pluginsFile,
    JSON.stringify({
      schemaVersion: 1,
      plugins: [
        {
          id: "demo-lib",
          endpoint: mockPluginUrl,
          visibility: "public",
          enabled: true,
        },
      ],
    }),
  );

  execFileSync(
    binPath,
    ["admin", "user", "create", "--db", dbPath, "--username", "alice", "--role", "user"],
    { input: "integrationpw123\n", stdio: ["pipe", "inherit", "inherit"] },
  );

  const corePort = await getFreePort();
  coreUrl = `http://127.0.0.1:${corePort}`;
  coreProc = spawn(
    binPath,
    [
      "serve",
      "--listen",
      `127.0.0.1:${corePort}`,
      "--db",
      dbPath,
      "--plugins",
      pluginsFile,
      "--plugin-url-allowlist",
      "http://127.0.0.1:*",
      "--insecure-dev-cookies",
    ],
    { cwd: repoRoot },
  );

  await waitForHealth(coreUrl);

  browser = await chromium.launch({ headless: true });
  context = await browser.newContext();
  page = await context.newPage();
});

after(async () => {
  await browser?.close();
  if (coreProc && !coreProc.killed) {
    coreProc.kill("SIGTERM");
  }
  mockPluginServer?.close();
  if (tmpDir) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("e2e: offline boot past session expiry, 412 conflict UI, navigator.locks orphan sweep, and WCAG 2 A/AA", async () => {
  // 1. Load app, sign in as alice, and download Chapter One from Demo Library.
  await page.goto(coreUrl, { waitUntil: "networkidle" });
  await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    if (!reg.active) throw new Error("Service worker not active");
  });

  await page.click("#menu-btn");
  await page.click('.nav-tab[data-nav-section="account"]');
  await page.fill("#login-username", "alice");
  await page.fill("#login-password", "integrationpw123");
  await page.click('#nav-panel-account button[type="submit"]');
  await page.waitForSelector('#nav-panel-account:has-text("Signed in as alice")');

  await page.click('.nav-tab[data-nav-section="sources"]');
  await page.click('#nav-panel-sources button:has-text("Browse Source")');
  await page.waitForSelector('#nav-panel-sources button:has-text("Add")');
  await page.click('#nav-panel-sources button:has-text("Add")');
  await page.waitForSelector('#nav-panel-sources button:has-text("Open")');

  await page.click('.nav-tab[data-nav-section="library"]');
  await page.waitForSelector('#nav-panel-library button:has-text("Open")');
  await page.click('#nav-panel-library button:has-text("Open")');

  await page.waitForSelector('#location-label:has-text("Offline Classics — Chapter One")');
  await page.waitForSelector('#sentence-progress:has-text("Sentence 1 / 2")');
  assert.equal(await page.locator("#empty-state").isHidden(), true);
  assert.equal(((await page.locator("#transcript-content").textContent()) ?? "").trim(), "");

  // 2. Simulate session expiration + full offline boot via Service Worker & IDB.
  await context.clearCookies();
  await context.setOffline(true);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('#location-label:has-text("Offline Classics — Chapter One")');
  await page.waitForSelector('#sentence-progress:has-text("Sentence 1 / 2")');

  // 3. Reconnect online: expired session triggers non-blocking sign-in banner without losing text.
  await context.setOffline(false);
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector('#location-label:has-text("Offline Classics — Chapter One")');
  await page.waitForSelector('#sentence-progress:has-text("Sentence 1 / 2")');
  await page.waitForSelector('#auth-banner:not([hidden])');

  // 4. Sign back in, move thread offline by clicking a word, move server to rev 2, and sync to trigger 412 diff UI.
  await page.click("#auth-banner-signin-btn");
  await page.fill("#login-username", "alice");
  await page.fill("#login-password", "integrationpw123");
  await page.click('#nav-panel-account button[type="submit"]');
  await page.waitForSelector('#nav-panel-account:has-text("Signed in as alice")');
  await page.click('#nav-panel-account button:has-text("Sync now")');
  await page.waitForSelector('#nav-panel-account:has-text("Pending sync operations: 0")');
  await page.click("#nav-close-btn");

  // Go offline cleanly, step to sentence 2 to reveal sentence 1, and click a revealed word token so app + IDB + outbox advance offline.
  await context.setOffline(true);
  await page.click("#next-sentence-btn");
  await page.waitForSelector('#transcript-content:has-text("Playwright")');
  await page.click('#transcript-content .word-token[data-token-index="2"]');
  await page.waitForTimeout(200);

  // Move thread on server directly to rev 2 (tokenIndex: 8).
  const cookies = await context.cookies(coreUrl);
  const sessCookie = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  const listRes = await fetch(`${coreUrl}/api/sync/threads`, {
    headers: { Cookie: sessCookie },
  });
  const listData = (await listRes.json()) as {
    threads: Array<{ id: string; revision: number; payload: Record<string, unknown> }>;
  };
  assert.ok(listData.threads.length >= 1, "Expected synced thread on server");
  const srvThread = listData.threads[0]!;

  const srvUpdateRes = await fetch(
    `${coreUrl}/api/sync/threads/${encodeURIComponent(srvThread.id)}`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Cookie: sessCookie,
        Origin: coreUrl,
        "X-LongMorse-CSRF": "1",
        "If-Match": `"rev-${srvThread.revision}"`,
      },
      body: JSON.stringify({
        payload: { ...srvThread.payload, tokenIndex: 8 },
      }),
    },
  );
  assert.equal(srvUpdateRes.status, 200);

  await context.setOffline(false);
  await page.click("#menu-btn");
  await page.click('.nav-tab[data-nav-section="account"]');
  await page.click('#nav-panel-account button:has-text("Sync now")');
  await page.waitForTimeout(400);
  await page.click("#nav-close-btn");

  await page.click("#threads-btn");
  await page.waitForSelector('#threads-conflict-banner:not([hidden])');
  await page.waitForSelector('#threads-modal button:has-text("Keep offline copy")');
  await page.waitForSelector('#threads-modal button:has-text("Use server version")');

  // 5. @axe-core/playwright WCAG 2 A/AA audit across Threads modal, Settings drawer, and Main player + 200% zoom reflow.
  const axeThreads = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa"])
    .analyze();
  assert.deepEqual(axeThreads.violations, [], `WCAG violations in Threads modal: ${JSON.stringify(axeThreads.violations)}`);
  await page.click("#threads-close-btn");

  await page.click("#settings-btn");
  const axeSettings = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa"])
    .analyze();
  assert.deepEqual(axeSettings.violations, [], `WCAG violations in Settings drawer: ${JSON.stringify(axeSettings.violations)}`);

  // Verify lower-left Threads bookmark SVG button, full-width Settings 5-tab no-overflow in EN & ES, and CW Abbreviations modal
  await page.setViewportSize({ width: 1280, height: 800 });
  const assertNoSettingsTabOverflow = async (label: string) => {
    const check = await page.evaluate(() => {
      const drawer = document.getElementById("settings-drawer")!;
      const tablist = document.querySelector(".settings-tabs")!;
      const drawerRect = drawer.getBoundingClientRect();
      const tabs = [...tablist.querySelectorAll<HTMLElement>("[data-settings-tab]")];
      return {
        tablistOverflow: tablist.scrollWidth > tablist.clientWidth + 1,
        tabs: tabs.map((t) => {
          const r = t.getBoundingClientRect();
          return {
            id: t.id,
            text: (t.textContent ?? "").trim(),
            clippedRight: r.right > drawerRect.right + 1,
            clippedLeft: r.left < drawerRect.left - 1,
            selfOverflow: t.scrollWidth > t.clientWidth + 1,
          };
        }),
      };
    });
    assert.equal(check.tablistOverflow, false, `${label}: settings tablist overflows`);
    for (const tab of check.tabs) {
      assert.equal(tab.clippedRight, false, `${label}: ${tab.id} clipped right`);
      assert.equal(tab.clippedLeft, false, `${label}: ${tab.id} clipped left`);
      assert.equal(tab.selfOverflow, false, `${label}: ${tab.id} overflows itself`);
    }
  };

  await assertNoSettingsTabOverflow("EN desktop");
  await page.click("#tab-text");
  await page.click("#cw-abbreviations-configure-btn");
  await page.waitForSelector("#cw-abbreviations-modal:not([hidden])");
  const modalBoxCount = await page.locator('#cw-abbreviations-list input[type="checkbox"]').count();
  assert.ok(modalBoxCount > 0, "Expected CW abbreviation checkboxes inside second modal");
  await page.click("#cw-abbreviations-done-btn");
  await page.waitForSelector("#cw-abbreviations-modal", { state: "hidden" });

  await page.click("#tab-style");
  await page.selectOption("#set-language", "es");
  await page.waitForFunction(() => document.documentElement.lang === "es");
  assert.equal((await page.locator("#tab-style .tab-label-long").textContent())?.trim(), "Apariencia");
  assert.equal((await page.locator("#tab-text .tab-label-long").textContent())?.trim(), "Texto y lectura");
  await assertNoSettingsTabOverflow("ES desktop");
  await page.selectOption("#set-language", "en");
  await page.waitForFunction(() => document.documentElement.lang === "en");

  await page.click("#settings-close-btn");

  const threadsCheck = await page.evaluate(() => {
    const topHas = document.querySelector("#top-bar #threads-btn") !== null;
    const bottomBtns = [...document.querySelectorAll("#bottom-controls button")];
    return {
      topHas,
      firstBottomId: bottomBtns[0]?.id ?? null,
      hasSvg: document.querySelector("#bottom-controls #threads-btn svg path") !== null,
    };
  });
  assert.deepEqual(threadsCheck, {
    topHas: false,
    firstBottomId: "threads-btn",
    hasSvg: true,
  });

  const axeMain = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa"])
    .analyze();
  assert.deepEqual(axeMain.violations, [], `WCAG violations on main player: ${JSON.stringify(axeMain.violations)}`);

  const hasAriaLiveOnTranscript = await page.evaluate(() => {
    const vp = document.getElementById("transcript-viewport");
    if (!vp) return false;
    return vp.hasAttribute("aria-live") || vp.querySelector("[aria-live]") !== null;
  });
  assert.equal(hasAriaLiveOnTranscript, false);

  await page.setViewportSize({ width: 640, height: 480 });
  const reflow640 = await page.evaluate(
    () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
  );
  assert.equal(reflow640, true, "Expected zero horizontal overflow at 640px (200% desktop reflow)");

  // 6. navigator.locks import_staging orphan sweep on parallel tab reload.
  const lockPage = await context.newPage();
  await lockPage.goto(coreUrl, { waitUntil: "domcontentloaded" });
  await lockPage.evaluate(() => {
    void navigator.locks.request("longmorse:import:live-import", () => new Promise<void>((resolve) => {
      (window as unknown as { __releaseLiveLock?: () => void }).__releaseLiveLock = resolve;
    }));
  });

  await page.evaluate(async () => {
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open("longmorse", 1);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(["import_staging"], "readwrite");
        const s = tx.objectStore("import_staging");
        s.put({
          importId: "live-import",
          unitId: "u-live",
          pluginId: "demo-lib",
          parserVersion: 1,
          workId: "w-live",
          origin: "remote",
          compressedGzip: new Uint8Array([1, 2, 3]),
          createdAtMs: Date.now(),
        });
        s.put({
          importId: "orphan-import",
          unitId: "u-orphan",
          pluginId: "demo-lib",
          parserVersion: 1,
          workId: "w-orphan",
          origin: "remote",
          compressedGzip: new Uint8Array([1, 2, 3]),
          createdAtMs: Date.now(),
        });
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
    });
  });

  await page.reload({ waitUntil: "networkidle" });
  const remainingStagingIds = await page.evaluate(async () => {
    return new Promise<string[]>((resolve, reject) => {
      const req = indexedDB.open("longmorse", 1);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(["import_staging"], "readonly");
        const getAll = tx.objectStore("import_staging").getAll();
        getAll.onsuccess = () => {
          const ids = (getAll.result as Array<{ importId: string }>).map((r) => r.importId);
          db.close();
          resolve(ids);
        };
      };
    });
  });

  assert.deepEqual(remainingStagingIds, ["live-import"]);

  await lockPage.evaluate(() => {
    (window as unknown as { __releaseLiveLock?: () => void }).__releaseLiveLock?.();
  });
  await lockPage.close();
});
