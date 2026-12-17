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
            role: "admin",
            status: "active",
            createdAt: "2026-12-16T00:00:00Z",
            updatedAt: "2026-12-16T00:00:00Z",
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
  const aliceBtns = [...rows[0]!.querySelectorAll("button")];
  assert.equal(aliceBtns[0]?.disabled, true); // Disable
  assert.equal(aliceBtns[1]?.disabled, false); // Reset Password
  assert.equal(aliceBtns[2]?.disabled, true); // Delete

  const bobBtns = [...rows[1]!.querySelectorAll("button")];
  assert.equal(bobBtns[0]?.disabled, false);
  assert.equal(bobBtns[2]?.disabled, false);

  // Inline Delete opens confirmation row, Escape dismisses, Confirm Delete submits CSRF without Content-Type.
  bobBtns[2]!.click();
  const inlineBoxes = doc.querySelectorAll(".admin-inline-box");
  assert.equal(inlineBoxes.length, 1);
  const escEv = new doc.defaultView!.Event("keydown", { bubbles: true });
  Object.defineProperty(escEv, "key", { value: "Escape" });
  inlineBoxes[0]!.dispatchEvent(escEv);
  assert.equal(doc.querySelectorAll(".admin-inline-box").length, 0);

  [...doc.querySelectorAll("#users-tbody tr")][1]!
    .querySelectorAll("button")[2]!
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
    .querySelectorAll("button")[1]!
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
