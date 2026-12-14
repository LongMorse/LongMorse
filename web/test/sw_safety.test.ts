import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

function findSwPath(): string {
  const cwd = process.cwd();
  return fs.existsSync(path.join(cwd, "web/sw.js"))
    ? path.join(cwd, "web/sw.js")
    : path.resolve(cwd, "../sw.js");
}

interface MockResponseInit {
  status?: number;
  redirected?: boolean;
  headers?: Record<string, string>;
  body?: string;
}

class MockSwResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly redirected: boolean;
  readonly headers: Map<string, string>;
  readonly body: string;

  constructor(init: MockResponseInit = {}) {
    this.status = init.status ?? 200;
    this.ok = this.status >= 200 && this.status < 300;
    this.redirected = init.redirected ?? false;
    this.headers = new Map(
      Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    this.body = init.body ?? "";
  }

  clone(): MockSwResponse {
    return new MockSwResponse({
      status: this.status,
      redirected: this.redirected,
      headers: Object.fromEntries(this.headers),
      body: this.body,
    });
  }
}

function createSwHarness(fetchHandler: (url: string) => MockSwResponse) {
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  const store = new Map<string, Map<string, MockSwResponse>>();

  const ensureBucket = (name: string) => {
    let b = store.get(name);
    if (!b) {
      b = new Map();
      store.set(name, b);
    }
    return b;
  };

  const caches = {
    open: async (name: string) => {
      const b = ensureBucket(name);
      return {
        put: async (req: string | { url: string }, resp: MockSwResponse) => {
          const key = typeof req === "string" ? req : req.url;
          b.set(key, resp);
        },
        match: async (req: string | { url: string }) => {
          const key = typeof req === "string" ? req : req.url;
          return b.get(key);
        },
      };
    },
    keys: async () => [...store.keys()],
    delete: async (name: string) => store.delete(name),
  };

  const self = {
    location: { origin: "https://morse.example" },
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      const arr = listeners.get(type) ?? [];
      arr.push(fn);
      listeners.set(type, arr);
    },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };

  const code = fs.readFileSync(findSwPath(), "utf8");
  vm.runInNewContext(code, {
    self,
    caches,
    fetch: async (req: string | { url: string }) => {
      const url = typeof req === "string" ? req : req.url;
      return fetchHandler(url);
    },
    URL,
  });

  return { listeners, store };
}

test("sw_safety: install & activate manage only longmorse-shell-* while preserving longmorse-workers", async () => {
  const { listeners, store } = createSwHarness((url) => {
    if (url.includes("styles.css")) {
      return new MockSwResponse({ status: 302, redirected: true });
    }
    return new MockSwResponse({ status: 200 });
  });

  // Pre-seed an obsolete shell cache and the worker cache
  store.set("longmorse-shell-v0", new Map());
  store.set("longmorse-workers", new Map([["/plugins/p/worker.js", new MockSwResponse()]]));

  let waitPromise: Promise<unknown> | undefined;
  for (const fn of listeners.get("install") ?? []) {
    fn({
      waitUntil: (p: Promise<unknown>) => {
        waitPromise = p;
      },
    });
  }
  await waitPromise;

  const shellCache = store.get("longmorse-shell-v1");
  assert.ok(shellCache);
  assert.ok(shellCache.has("./index.html"));
  // Redirected styles.css response must NOT be cached
  assert.equal(shellCache.has("./styles.css"), false);

  let actPromise: Promise<unknown> | undefined;
  for (const fn of listeners.get("activate") ?? []) {
    fn({
      waitUntil: (p: Promise<unknown>) => {
        actPromise = p;
      },
    });
  }
  await actPromise;

  assert.equal(store.has("longmorse-shell-v0"), false);
  assert.equal(store.has("longmorse-workers"), true);
});

test("sw_safety: bypasses auth/api/admin/plugin API routes and rejects redirected or wrong-MIME worker responses", async () => {
  let activeMockResponse = new MockSwResponse({ status: 200 });
  const { listeners, store } = createSwHarness(() => activeMockResponse);

  const dispatchFetch = async (
    url: string,
    method = "GET",
  ): Promise<{ intercepted: boolean; response?: MockSwResponse }> => {
    let respPromise: Promise<MockSwResponse> | undefined;
    for (const fn of listeners.get("fetch") ?? []) {
      fn({
        request: { url, method, mode: "cors" },
        respondWith: (p: Promise<MockSwResponse>) => {
          respPromise = p;
        },
      });
    }
    if (!respPromise) {
      return { intercepted: false };
    }
    return { intercepted: true, response: await respPromise };
  };

  for (const bypassUrl of [
    "https://morse.example/auth/login",
    "https://morse.example/api/sync/threads",
    "https://morse.example/admin/users",
    "https://morse.example/plugins/demo/api/browse",
    "https://morse.example/plugins/demo/auth/callback",
    "https://morse.example/healthz",
  ]) {
    const res = await dispatchFetch(bypassUrl);
    assert.equal(res.intercepted, false, `Expected network bypass for ${bypassUrl}`);
  }

  // Redirected worker bundle must NOT be cached into longmorse-workers
  activeMockResponse = new MockSwResponse({
    status: 200,
    redirected: true,
    headers: { "content-type": "application/javascript" },
  });
  await dispatchFetch("https://morse.example/plugins/demo/worker-abc.js");
  assert.equal(store.get("longmorse-workers")?.size ?? 0, 0);

  // Wrong MIME (text/html instead of application/javascript) must NOT be cached
  activeMockResponse = new MockSwResponse({
    status: 200,
    redirected: false,
    headers: { "content-type": "text/html" },
  });
  await dispatchFetch("https://morse.example/plugins/demo/worker-abc.js");
  assert.equal(store.get("longmorse-workers")?.size ?? 0, 0);

  // Valid JS worker response IS cached
  activeMockResponse = new MockSwResponse({
    status: 200,
    redirected: false,
    headers: { "content-type": "application/javascript; charset=utf-8" },
  });
  await dispatchFetch("https://morse.example/plugins/demo/worker-abc.js");
  assert.equal(store.get("longmorse-workers")?.size ?? 0, 1);
});

test("sw_safety: SHELL_URLS precaches every compiled JS module from web/src", () => {
  const swPath = findSwPath();
  const webDir = path.dirname(swPath);
  const srcDir = path.join(webDir, "src");
  const swSource = fs.readFileSync(swPath, "utf8");

  const tsFiles: string[] = [];
  const walk = (dir: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && ent.name.endsWith(".ts")) {
        const rel = path.relative(srcDir, full).replace(/\\/g, "/");
        tsFiles.push(`./js/${rel.slice(0, -3)}.js`);
      }
    }
  };
  walk(srcDir);

  assert.ok(tsFiles.length > 0, "Expected TypeScript sources under web/src");
  for (const jsUrl of tsFiles) {
    assert.ok(
      swSource.includes(`"${jsUrl}"`),
      `web/sw.js SHELL_URLS is missing compiled module ${jsUrl}`,
    );
  }
});
