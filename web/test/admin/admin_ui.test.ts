import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { parseHTML } from "linkedom";
import { AdminApiClient, type FetchLike } from "../../admin/api.js";
import { mountAdminApp } from "../../admin/admin.js";

function findAdminHtmlPath(): string {
  const cwd = process.cwd();
  return fs.existsSync(path.join(cwd, "web/admin/index.html"))
    ? path.join(cwd, "web/admin/index.html")
    : path.resolve(cwd, "../admin/index.html");
}

function loadAdminDocument(): Document {
  const html = fs.readFileSync(findAdminHtmlPath(), "utf8");
  return parseHTML(html).document;
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

interface RecordedCall {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
}

function mockResp(
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): Response {
  const hdrs = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    headers: {
      get: (name: string) => hdrs.get(name.toLowerCase()) ?? null,
    },
    text: async () => JSON.stringify(payload),
  } as unknown as Response;
}

test("admin_ui: HTML has zero inline scripts or inline event handlers", () => {
  const doc = loadAdminDocument();
  const scripts = [...doc.querySelectorAll("script")];
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0]?.getAttribute("src"), "/admin/admin.js");
  assert.equal((scripts[0]?.textContent ?? "").trim(), "");
  assert.equal(doc.querySelector("[style]"), null);
  for (const el of doc.querySelectorAll("*")) {
    for (const attr of el.getAttributeNames()) {
      assert.equal(
        attr.toLowerCase().startsWith("on"),
        false,
        `Unexpected inline handler ${attr}`,
      );
    }
  }
});

test("admin_ui: loads via Promise.allSettled, enforces self-lockout UI, CSRF/Content-Type headers, and inline flows", async () => {
  const doc = loadAdminDocument();
  const calls: RecordedCall[] = [];
  let pluginsBroken = true;

  const fetchMock: FetchLike = async (input, init) => {
    const url = typeof input === "string" ? input : String(input);
    const method = init?.method ?? "GET";
    const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawHeaders)) {
      headers[k] = v;
    }
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ method, url, headers, body });

    if (method === "GET" && url === "/admin/api/users") {
      return mockResp(200, {
        currentUsername: "alice",
        users: [
          {
            userId: "u-alice",
            username: "alice",
            email: "alice@example.com",
            role: "admin",
            status: "active",
            createdAt: "2026-12-16T01:23:45.678901234Z",
            updatedAt: "2026-12-16T01:23:45.678901234Z",
          },
          {
            userId: "u-bob",
            username: "bob",
            role: "user",
            status: "active",
            createdAt: "2026-12-16T00:00:00Z",
            updatedAt: "2026-12-16T00:00:00Z",
          },
        ],
      });
    }
    if (method === "GET" && url.startsWith("/admin/api/grants")) {
      return mockResp(200, { grants: [] });
    }
    if (method === "GET" && url === "/admin/api/plugins") {
      if (pluginsBroken) {
        return mockResp(422, {
          error: { code: "invalid_plugins_config", message: "bad plugins.json" },
        });
      }
      return mockResp(200, { configured: [], orphaned: ["old-plugin"] });
    }
    if (method === "GET" && url === "/admin/api/plugins/status") {
      if (pluginsBroken) {
        return mockResp(422, {
          error: { code: "invalid_plugins_config", message: "bad plugins.json" },
        });
      }
      return mockResp(200, { plugins: [], allHealthy: true });
    }
    if (method === "GET" && url === "/admin/api/cleanup") {
      return mockResp(200, { jobs: [] });
    }
    if (method === "POST" && url === "/admin/api/users/alice/reset-password") {
      return mockResp(200, {
        user: {
          userId: "u-alice",
          username: "alice",
          role: "admin",
          status: "active",
          createdAt: "2026-12-16T00:00:00Z",
          updatedAt: "2026-12-16T00:00:00Z",
        },
        sessionCleared: true,
      });
    }
    if (method === "DELETE" && url === "/admin/api/users/bob") {
      return mockResp(200, {
        userId: "u-bob",
        cleanup: { claimed: 1, succeeded: 1, failed: 0, orphaned: 0 },
      });
    }
    if (method === "POST" && url === "/admin/api/cleanup/flush") {
      return mockResp(200, {
        claimed: 3,
        succeeded: 2,
        failed: 1,
        orphaned: 0,
      });
    }
    return mockResp(404, { error: { code: "not_found", message: "not found" } });
  };

  await mountAdminApp(doc, new AdminApiClient(fetchMock));

  // Partial failure in plugins.json shows inline plugins error while keeping Users working.
  assert.equal(
    doc.getElementById("admin-current-user")?.textContent,
    "Signed in: alice",
  );
  const pluginsErr = doc.getElementById("plugins-section-error")!;
  assert.equal(pluginsErr.hidden, false);
  assert.match(pluginsErr.textContent ?? "", /invalid_plugins_config/);
  assert.equal(doc.getElementById("users-section-error")?.hidden, true);

  // Self-Disable and Self-Delete buttons on alice row are disabled.
  const rows = [...doc.querySelectorAll("#users-tbody tr")];
  assert.equal(rows.length, 2);
  const aliceCells = [...rows[0]!.querySelectorAll("td")].map((td) => td.textContent);
  assert.equal(aliceCells[1], "alice@example.com");
  assert.equal(aliceCells[4], "2026-12-16 01:23:45");
  const bobCells = [...rows[1]!.querySelectorAll("td")].map((td) => td.textContent);
  assert.equal(bobCells[1], "");
  assert.equal(bobCells[4], "2026-12-16 00:00:00");
  const aliceBtns = [...rows[0]!.querySelectorAll("button")];
  assert.equal(aliceBtns[0]?.disabled, true); // Disable
  assert.equal(aliceBtns[1]?.disabled, false); // Set Email
  assert.equal(aliceBtns[2]?.disabled, false); // Reset Password
  assert.equal(aliceBtns[3]?.disabled, true); // Delete

  const bobBtns = [...rows[1]!.querySelectorAll("button")];
  assert.equal(bobBtns[0]?.disabled, false);
  assert.equal(bobBtns[3]?.disabled, false);

  // Inline Delete opens confirmation row, Escape dismisses, Confirm Delete submits CSRF without Content-Type.
  bobBtns[3]!.click();
  const inlineBoxes = doc.querySelectorAll(".admin-inline-box");
  assert.equal(inlineBoxes.length, 1);
  const escEv = new doc.defaultView!.Event("keydown", { bubbles: true });
  Object.defineProperty(escEv, "key", { value: "Escape" });
  inlineBoxes[0]!.dispatchEvent(escEv);
  assert.equal(doc.querySelectorAll(".admin-inline-box").length, 0);

  [...doc.querySelectorAll("#users-tbody tr")][1]!
    .querySelectorAll("button")[3]!
    .click();
  const confirmDelBtn = [
    ...doc.querySelectorAll(".admin-inline-box button"),
  ].find((b) => b.textContent === "Confirm Delete") as HTMLButtonElement;
  confirmDelBtn.click();
  await flush();

  const delCall = calls.find(
    (c) => c.method === "DELETE" && c.url === "/admin/api/users/bob",
  );
  assert.ok(delCall);
  assert.equal(delCall.headers["X-LongMorse-CSRF"], "1");
  assert.equal(delCall.headers["Content-Type"], undefined);

  // Flush Due Jobs shows claimed/succeeded/failed/orphaned without Content-Type on bodyless POST.
  (doc.getElementById("flush-cleanup-btn") as HTMLButtonElement).click();
  await flush();
  const flushCall = calls.find((c) => c.url === "/admin/api/cleanup/flush");
  assert.ok(flushCall);
  assert.equal(flushCall.headers["X-LongMorse-CSRF"], "1");
  assert.equal(flushCall.headers["Content-Type"], undefined);
  assert.match(
    doc.getElementById("cleanup-stats-summary")?.textContent ?? "",
    /Claimed: 3, Succeeded: 2, Failed: 1, Orphaned: 0/,
  );

  // Self Reset Password enforces >=12 chars, then sends Content-Type: application/json and shows re-auth banner on sessionCleared.
  pluginsBroken = false;
  [...doc.querySelectorAll("#users-tbody tr")][0]!
    .querySelectorAll("button")[2]!
    .click();
  const resetForm = doc.querySelector(
    "#users-tbody form.admin-inline-box",
  ) as HTMLFormElement;
  const resetInput = resetForm.querySelector("input") as HTMLInputElement;
  resetInput.value = "short";
  resetForm.dispatchEvent(
    new doc.defaultView!.Event("submit", { cancelable: true }),
  );
  await flush();
  assert.equal(doc.getElementById("users-section-error")?.hidden, false);

  resetInput.value = "a valid long admin passphrase";
  resetForm.dispatchEvent(
    new doc.defaultView!.Event("submit", { cancelable: true }),
  );
  await flush();

  const resetCall = calls.find(
    (c) => c.url === "/admin/api/users/alice/reset-password",
  );
  assert.ok(resetCall);
  assert.equal(resetCall.headers["X-LongMorse-CSRF"], "1");
  assert.equal(resetCall.headers["Content-Type"], "application/json");
  assert.equal(doc.getElementById("admin-auth-banner")?.hidden, false);
});

function selectOptionValue(selectEl: HTMLSelectElement, value: string): void {
  let target: HTMLOptionElement | null = null;
  for (const opt of selectEl.options) {
    if (opt.value === value) {
      target = opt;
    } else {
      opt.selected = false;
    }
  }
  if (target) {
    target.selected = true;
  }
}

function dispatchKey(doc: Document, target: EventTarget, key: string): Event {
  const ev = new doc.defaultView!.Event("keydown", {
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(ev, "key", { value: key });
  target.dispatchEvent(ev);
  return ev;
}

test("admin_ui: Grants plugin <select> filters to admin-gated plugins and username combobox supports substring search & validation", async () => {
  const doc = loadAdminDocument();
  const calls: RecordedCall[] = [];
  let pluginPhase: "publicOnly" | "withAdminGated" = "publicOnly";

  const fetchMock: FetchLike = async (input, init) => {
    const url = typeof input === "string" ? input : String(input);
    const method = init?.method ?? "GET";
    const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawHeaders)) {
      headers[k] = v;
    }
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ method, url, headers, body });

    if (method === "GET" && url === "/admin/api/users") {
      return mockResp(200, {
        currentUsername: "alice",
        users: [
          {
            userId: "u-alice",
            username: "alice",
            email: "alice@example.com",
            role: "admin",
            status: "active",
            createdAt: "2026-12-16T01:23:45.678901234Z",
            updatedAt: "2026-12-16T01:23:45.678901234Z",
          },
          {
            userId: "u-bob",
            username: "bob",
            role: "user",
            status: "active",
            createdAt: "2026-12-16T00:00:00Z",
            updatedAt: "2026-12-16T00:00:00Z",
          },
          {
            userId: "u-malcolm",
            username: "malcolm",
            role: "user",
            status: "active",
            createdAt: "2026-12-16T00:00:00Z",
            updatedAt: "2026-12-16T00:00:00Z",
          },
        ],
      });
    }
    if (method === "GET" && url.startsWith("/admin/api/grants")) {
      return mockResp(200, {
        grants: [
          {
            pluginId: "legacy-rss",
            userId: "u-bob",
            username: "bob",
            note: "grandfathered",
            grantedAt: "2026-12-16T00:00:00Z",
          },
        ],
      });
    }
    if (method === "GET" && url === "/admin/api/plugins") {
      if (pluginPhase === "publicOnly") {
        return mockResp(200, {
          configured: [
            {
              id: "epub",
              endpoint: "http://longmorse-epub:8080",
              visibility: "public",
              enabled: true,
            },
          ],
          orphaned: ["old-plugin"],
        });
      }
      return mockResp(200, {
        configured: [
          {
            id: "epub",
            endpoint: "http://longmorse-epub:8080",
            visibility: "public",
            enabled: true,
          },
          {
            id: "premium",
            endpoint: "http://longmorse-premium:8080",
            visibility: "admin-gated",
            enabled: true,
          },
          {
            id: "bible",
            endpoint: "http://longmorse-bible:8080",
            visibility: "admin-gated",
            enabled: true,
          },
        ],
        orphaned: ["old-plugin"],
      });
    }
    if (
      method === "GET" &&
      (url === "/admin/api/plugins/status" ||
        url === "/admin/api/plugins/status/refresh")
    ) {
      return mockResp(200, { plugins: [], allHealthy: true });
    }
    if (method === "POST" && url === "/admin/api/plugins/status/refresh") {
      return mockResp(200, { plugins: [], allHealthy: true });
    }
    if (method === "GET" && url === "/admin/api/cleanup") {
      return mockResp(200, { jobs: [] });
    }
    if (method === "POST" && url === "/admin/api/grants") {
      const parsed = JSON.parse(body ?? "{}") as {
        pluginId: string;
        username: string;
        note: string;
      };
      return mockResp(201, {
        pluginId: parsed.pluginId,
        userId: "u-malcolm",
        username: parsed.username,
        note: parsed.note,
        grantedAt: "2026-12-17T00:00:00Z",
      });
    }
    return mockResp(404, { error: { code: "not_found", message: "not found" } });
  };

  await mountAdminApp(doc, new AdminApiClient(fetchMock));

  const addPluginSelect = doc.getElementById(
    "add-grant-plugin",
  ) as HTMLSelectElement;
  const addSubmitBtn = doc.getElementById(
    "add-grant-submit-btn",
  ) as HTMLButtonElement;
  const filterPluginSelect = doc.getElementById(
    "filter-grant-plugin",
  ) as HTMLSelectElement;
  const addUserInput = doc.getElementById("add-grant-user") as HTMLInputElement;
  const addUserListbox = doc.getElementById("add-grant-user-listbox")!;
  const filterUserInput = doc.getElementById(
    "filter-grant-user",
  ) as HTMLInputElement;
  const filterUserListbox = doc.getElementById("filter-grant-user-listbox")!;

  // With only "public" plugins configured, Add Grant plugin select and submit are disabled.
  assert.equal(addPluginSelect.disabled, true);
  assert.equal(addSubmitBtn.disabled, true);
  assert.equal(addPluginSelect.options.length, 1);
  assert.match(
    addPluginSelect.options[0]?.textContent ?? "",
    /No admin-gated plugins configured/,
  );

  // Filter select includes All plugins + distinct grants/orphaned plugin IDs.
  assert.deepEqual(
    [...filterPluginSelect.options].map((o) => o.value),
    ["", "legacy-rss", "old-plugin"],
  );

  // Refresh plugins to load two admin-gated plugins ("bible", "premium") + "epub" (public).
  pluginPhase = "withAdminGated";
  (doc.getElementById("refresh-plugins-btn") as HTMLButtonElement).click();
  await flush();

  assert.equal(addPluginSelect.disabled, false);
  assert.equal(addSubmitBtn.disabled, false);
  assert.deepEqual(
    [...addPluginSelect.options].map((o) => o.value),
    ["bible", "premium"],
  );
  assert.deepEqual(
    [...filterPluginSelect.options].map((o) => o.value),
    ["", "bible", "legacy-rss", "old-plugin", "premium"],
  );

  // Case-insensitive substring filtering in Add Grant username combobox.
  addUserInput.value = "AL";
  addUserInput.dispatchEvent(new doc.defaultView!.Event("input"));
  assert.equal(addUserListbox.hidden, false);
  assert.equal(addUserInput.getAttribute("aria-expanded"), "true");
  const matchedOpts = [
    ...addUserListbox.querySelectorAll('[role="option"]'),
  ].map((el) => el.textContent);
  assert.deepEqual(matchedOpts, ["alice", "malcolm"]);

  // ArrowDown / ArrowUp wrap and track aria-activedescendant / aria-selected; Enter commits without form submit.
  dispatchKey(doc, addUserInput, "ArrowDown");
  assert.equal(
    addUserInput.getAttribute("aria-activedescendant"),
    "add-grant-user-listbox-opt-0",
  );
  dispatchKey(doc, addUserInput, "ArrowUp");
  assert.equal(
    addUserInput.getAttribute("aria-activedescendant"),
    "add-grant-user-listbox-opt-1",
  );
  assert.equal(
    doc
      .getElementById("add-grant-user-listbox-opt-1")
      ?.getAttribute("aria-selected"),
    "true",
  );
  const enterEv = dispatchKey(doc, addUserInput, "Enter");
  assert.equal(enterEv.defaultPrevented, true);
  assert.equal(addUserInput.value, "malcolm");
  assert.equal(addUserListbox.hidden, true);
  assert.equal(
    calls.some((c) => c.method === "POST" && c.url === "/admin/api/grants"),
    false,
  );

  // Empty-match feedback & Escape closes popup without clearing input value.
  addUserInput.value = "zzz";
  addUserInput.dispatchEvent(new doc.defaultView!.Event("input"));
  assert.equal(addUserListbox.hidden, false);
  assert.equal(addUserListbox.querySelectorAll('[role="option"]').length, 0);
  assert.match(addUserListbox.textContent ?? "", /No matching users/);
  const escEv = dispatchKey(doc, addUserInput, "Escape");
  assert.equal(escEv.defaultPrevented, true);
  assert.equal(addUserListbox.hidden, true);
  assert.equal(addUserInput.value, "zzz");

  // Exact-username validation blocks submit when input is not an existing user.
  const addGrantForm = doc.getElementById("add-grant-form") as HTMLFormElement;
  addGrantForm.dispatchEvent(
    new doc.defaultView!.Event("submit", { cancelable: true }),
  );
  await flush();
  assert.equal(doc.getElementById("grants-section-error")?.hidden, false);
  assert.match(
    doc.getElementById("grants-section-error")?.textContent ?? "",
    /existing username/i,
  );
  assert.equal(
    calls.some((c) => c.method === "POST" && c.url === "/admin/api/grants"),
    false,
  );

  // Pointer click selects option and valid Add Grant submits CSRF + JSON payload.
  addUserInput.value = "mal";
  addUserInput.dispatchEvent(new doc.defaultView!.Event("input"));
  (
    addUserListbox.querySelector('[role="option"]') as HTMLElement
  ).click();
  assert.equal(addUserInput.value, "malcolm");
  assert.equal(addUserListbox.hidden, true);

  selectOptionValue(addPluginSelect, "premium");
  (doc.getElementById("add-grant-note") as HTMLInputElement).value = "beta";
  addGrantForm.dispatchEvent(
    new doc.defaultView!.Event("submit", { cancelable: true }),
  );
  await flush();

  const addCall = calls.find(
    (c) => c.method === "POST" && c.url === "/admin/api/grants",
  );
  assert.ok(addCall);
  assert.equal(addCall.headers["X-LongMorse-CSRF"], "1");
  assert.equal(addCall.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(addCall.body ?? "{}"), {
    pluginId: "premium",
    username: "malcolm",
    note: "beta",
  });

  // Filter combobox + plugin select submits query params and preserves selected filter across refresh.
  filterUserInput.value = "ob";
  filterUserInput.dispatchEvent(new doc.defaultView!.Event("input"));
  (
    filterUserListbox.querySelector('[role="option"]') as HTMLElement
  ).click();
  assert.equal(filterUserInput.value, "bob");
  selectOptionValue(filterPluginSelect, "legacy-rss");
  const filterForm = doc.getElementById("grants-filter-form") as HTMLFormElement;
  filterForm.dispatchEvent(
    new doc.defaultView!.Event("submit", { cancelable: true }),
  );
  await flush();

  const filterCall = calls.find(
    (c) =>
      c.method === "GET" &&
      c.url === "/admin/api/grants?user=bob&plugin=legacy-rss",
  );
  assert.ok(
    filterCall,
    `Expected filtered grants call, got: ${JSON.stringify(calls.filter((c) => c.url.includes("grants")).map((c) => `${c.method} ${c.url}`))}`,
  );
  assert.equal(
    [...filterPluginSelect.options].find((o) => o.selected)?.value,
    "legacy-rss",
  );
});

test("admin_ui: Honeypot Blocks modal is lazy-loaded and supports unblock and clear-all", async () => {
  const doc = loadAdminDocument();
  const calls: RecordedCall[] = [];
  let blocks = [
    { ip: "203.0.113.10", expiresAt: "2027-01-06T12:00:00Z" },
    { ip: "203.0.113.20", expiresAt: "2027-01-06T12:05:00Z" },
  ];

  const fetchImpl: FetchLike = async (rawUrl, init) => {
    const url = typeof rawUrl === "string" ? rawUrl : rawUrl.toString();
    const method = init?.method ?? "GET";
    const headers: Record<string, string> = {};
    if (init?.headers) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
    }
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ method, url, headers, body });

    if (url === "/api/me/bootstrap") {
      return mockResp(200, { authenticated: true, principal: { username: "admin", role: "admin" } });
    }
    if (url === "/admin/api/users") return mockResp(200, { users: [] });
    if (url === "/admin/api/grants") return mockResp(200, { grants: [] });
    if (url === "/admin/api/plugins") return mockResp(200, { configured: [], orphaned: [] });
    if (url === "/admin/api/plugins/status") return mockResp(200, { plugins: [], allHealthy: true });
    if (url === "/admin/api/cleanup") return mockResp(200, { jobs: [] });
    if (url === "/admin/api/honeypot" && method === "GET") {
      return mockResp(200, { blocks });
    }
    if (url === "/admin/api/honeypot/clear" && method === "POST") {
      const parsed = body ? (JSON.parse(body) as { ip?: string }) : {};
      if (parsed.ip) {
        blocks = blocks.filter((b) => b.ip !== parsed.ip);
        return mockResp(200, { deleted: 1 });
      }
      const deleted = blocks.length;
      blocks = [];
      return mockResp(200, { deleted });
    }
    return mockResp(404, { error: { code: "not_found", message: url } });
  };

  const api = new AdminApiClient(fetchImpl);
  await mountAdminApp(doc, api);
  await flush();

  // Must NOT fetch honeypot entries on initial page load.
  assert.equal(calls.some((c) => c.url.includes("/admin/api/honeypot")), false);
  const backdrop = doc.getElementById("honeypot-modal-backdrop") as HTMLElement;
  assert.equal(backdrop.hidden, true);

  // Open modal -> triggers lazy GET /admin/api/honeypot.
  (doc.getElementById("open-honeypot-modal-btn") as HTMLButtonElement).click();
  await flush();
  assert.equal(backdrop.hidden, false);
  assert.equal(calls.filter((c) => c.url === "/admin/api/honeypot").length, 1);
  const tbody = doc.getElementById("honeypot-tbody") as HTMLElement;
  assert.equal(tbody.querySelectorAll("tr").length, 2);

  // Unblock single IP with CSRF header.
  const firstUnblock = tbody.querySelector("button") as HTMLButtonElement;
  firstUnblock.click();
  await flush();
  const singleClear = calls.find((c) => c.url === "/admin/api/honeypot/clear");
  assert.ok(singleClear);
  assert.equal(singleClear.headers["x-longmorse-csrf"], "1");
  assert.equal(singleClear.body, JSON.stringify({ ip: "203.0.113.10" }));
  assert.equal(tbody.querySelectorAll("tr").length, 1);

  // Clear all remaining IPs.
  (doc.getElementById("honeypot-clear-all-btn") as HTMLButtonElement).click();
  await flush();
  assert.equal(tbody.querySelectorAll("tr").length, 0);
  assert.equal((doc.getElementById("honeypot-empty-note") as HTMLElement).hidden, false);

  // Close modal via Close button.
  (doc.getElementById("honeypot-modal-close-btn") as HTMLButtonElement).click();
  assert.equal(backdrop.hidden, true);
});
