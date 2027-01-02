import {
  MAX_ARCHIVE_COMPRESSED_BYTES,
  MAX_STALE_BUNDLE_RETRIES,
  WORKERS_CACHE_NAME,
} from "../core/constants.js";
import type {
  BootstrapPlugin,
  BrowseResponse,
  HelpDocument,
  ListeningThread,
  LongMorseDocument,
  ServerThreadPayload,
  SyncedSettings,
  WorkOutlineResponse,
} from "../core/types.js";

export interface BootstrapPayload {
  authenticated: boolean;
  principal: { userId: string; username: string; role: string } | null;
  coreDocSchemaVersion: number;
  registrationEnabled?: boolean;
  allowedPlugins: BootstrapPlugin[];
}

export interface DiagnosticFailureEntry {
  timestamp: string;
  method: string;
  path: string;
  status: number;
  code: string;
  requestId: string;
}

export class HttpStatusError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly requestId: string,
    public readonly bodyJson?: Record<string, unknown>,
    public readonly retryAfterSec?: number,
  ) {
    super(message);
    this.name = "HttpStatusError";
  }
}

export interface HttpClientOptions {
  fetchFn?: typeof fetch;
  cacheStorage?: CacheStorage;
  baseUrl?: string;
}

const MAX_RECENT_FAILURES = 25;

export class LongMorseHttpClient {
  private readonly fetchFn: typeof fetch;
  private readonly cacheStorage: CacheStorage | undefined;
  private readonly baseUrl: string;
  private readonly recentFailures: DiagnosticFailureEntry[] = [];

  constructor(opts: HttpClientOptions = {}) {
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.cacheStorage =
      opts.cacheStorage ??
      (typeof caches !== "undefined" ? caches : undefined);
    this.baseUrl = opts.baseUrl ?? "";
  }

  getRecentFailures(): readonly DiagnosticFailureEntry[] {
    return [...this.recentFailures];
  }

  private recordFailure(
    method: string,
    path: string,
    status: number,
    code: string,
    requestId: string,
  ): void {
    this.recentFailures.push({
      timestamp: new Date().toISOString(),
      method,
      path,
      status,
      code,
      requestId,
    });
    if (this.recentFailures.length > MAX_RECENT_FAILURES) {
      this.recentFailures.shift();
    }
  }

  private async request(
    method: string,
    path: string,
    init: {
      body?: unknown;
      headers?: Record<string, string>;
      signal?: AbortSignal;
      cache?: RequestCache;
    } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {
      ...(init.headers ?? {}),
    };
    if (method !== "GET" && method !== "HEAD") {
      headers["X-LongMorse-CSRF"] = "1";
    }
    let bodyStr: string | undefined;
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
      bodyStr = JSON.stringify(init.body);
    }

    const reqInit: RequestInit = {
      method,
      headers,
      credentials: "same-origin",
      body: bodyStr,
      signal: init.signal,
    };
    if (init.cache !== undefined) {
      reqInit.cache = init.cache;
    }
    const resp = await this.fetchFn(this.baseUrl + path, reqInit);

    if (!resp.ok && resp.status !== 304) {
      const reqId = resp.headers.get("X-Request-ID") ?? "";
      let errJson: Record<string, unknown> | undefined;
      let code = "http_error";
      let msg = `HTTP ${resp.status}`;
      try {
        errJson = (await resp.json()) as Record<string, unknown>;
        const nested = errJson.error as Record<string, unknown> | undefined;
        if (nested) {
          if (typeof nested.code === "string") {
            code = nested.code;
          }
          if (typeof nested.message === "string") {
            msg = nested.message;
          }
        }
      } catch {
        // Non-JSON error body.
      }
      const raRaw = resp.headers.get("Retry-After");
      const raParsed = raRaw ? Number.parseInt(raRaw.trim(), 10) : Number.NaN;
      const retryAfterSec =
        Number.isFinite(raParsed) && raParsed > 0 ? raParsed : undefined;
      this.recordFailure(method, path, resp.status, code, reqId);
      throw new HttpStatusError(
        resp.status,
        code,
        msg,
        reqId,
        errJson,
        retryAfterSec,
      );
    }
    return resp;
  }

  async getBootstrap(signal?: AbortSignal): Promise<BootstrapPayload> {
    const resp = await this.request("GET", "/api/me/bootstrap", { signal });
    const data = (await resp.json()) as BootstrapPayload;
    await this.precacheWorkerAssets(data.allowedPlugins);
    return data;
  }

  async precacheWorkerAssets(
    plugins: readonly BootstrapPlugin[],
  ): Promise<void> {
    if (!this.cacheStorage) {
      return;
    }
    const cache = await this.cacheStorage.open(WORKERS_CACHE_NAME);
    const activeUrls = new Set<string>();
    for (const p of plugins) {
      if (p.status === "ready" && p.clientPlugin) {
        for (const asset of p.clientPlugin.assets) {
          activeUrls.add(asset);
        }
      }
    }

    const existingKeys = await cache.keys();
    for (const req of existingKeys) {
      const u = new URL(req.url, "http://localhost");
      if (!activeUrls.has(u.pathname)) {
        await cache.delete(req);
      }
    }

    for (const assetPath of activeUrls) {
      const matched = await cache.match(assetPath);
      if (matched) {
        continue;
      }
      const resp = await this.fetchFn(this.baseUrl + assetPath, {
        credentials: "same-origin",
      });
      if (resp.ok && !resp.redirected) {
        const ct = (resp.headers.get("Content-Type") ?? "").toLowerCase();
        if (
          ct.includes("javascript") ||
          ct.includes("application/wasm")
        ) {
          await cache.put(assetPath, resp);
        }
      }
    }
  }

  /**
   * Executes an operation targeting a client plugin bundle and automatically
   * refreshes `/api/me/bootstrap` + retries at most `MAX_STALE_BUNDLE_RETRIES` (1)
   * time when `410 Gone` (`stale_plugin_bundle`) occurs.
   */
  async withStaleBundleRetry<T>(
    fn: () => Promise<T>,
    onRefreshBootstrap: () => Promise<void>,
  ): Promise<T> {
    let attempts = 0;
    while (true) {
      try {
        return await fn();
      } catch (err) {
        if (
          err instanceof HttpStatusError &&
          err.status === 410 &&
          attempts < MAX_STALE_BUNDLE_RETRIES
        ) {
          attempts += 1;
          await onRefreshBootstrap();
          continue;
        }
        throw err;
      }
    }
  }

  async login(
    username: string,
    password: string,
  ): Promise<{ userId: string; username: string; role: string }> {
    const resp = await this.request("POST", "/auth/login", {
      body: { username, password },
    });
    const data = (await resp.json()) as {
      principal: { userId: string; username: string; role: string };
    };
    return data.principal;
  }

  async logout(): Promise<void> {
    await this.request("POST", "/auth/logout");
  }

  async changePassword(
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    await this.request("POST", "/auth/password", {
      body: { currentPassword, newPassword },
    });
  }

  async registerAccount(
    username: string,
    password: string,
    email: string,
  ): Promise<{ status: string }> {
    const resp = await this.request("POST", "/auth/register", {
      body: { username, password, email },
    });
    return (await resp.json()) as { status: string };
  }

  async verifyEmail(
    token: string,
  ): Promise<{ userId: string; username: string; role: string }> {
    const resp = await this.request("POST", "/auth/verify-email", {
      body: { token },
    });
    const data = (await resp.json()) as {
      principal: { userId: string; username: string; role: string };
    };
    return data.principal;
  }

  async requestPasswordReset(identifier: string): Promise<{ status: string }> {
    const resp = await this.request("POST", "/auth/password-reset/request", {
      body: { identifier },
    });
    return (await resp.json()) as { status: string };
  }

  async confirmPasswordReset(
    token: string,
    newPassword: string,
  ): Promise<void> {
    await this.request("POST", "/auth/password-reset/confirm", {
      body: { token, newPassword },
    });
  }

  async getSyncedSettings(): Promise<{
    revision: number;
    settings: SyncedSettings | null;
  }> {
    const resp = await this.request("GET", "/api/sync/settings");
    return (await resp.json()) as {
      revision: number;
      settings: SyncedSettings | null;
    };
  }

  async putSyncedSettings(
    settings: SyncedSettings,
  ): Promise<{ revision: number; settings: SyncedSettings }> {
    const resp = await this.request("PUT", "/api/sync/settings", {
      body: { settings },
    });
    return (await resp.json()) as {
      revision: number;
      settings: SyncedSettings;
    };
  }

  async listRemoteThreads(): Promise<{
    threads: ServerThreadPayload[];
    maxActiveThreads?: number;
  }> {
    const resp = await this.request("GET", "/api/sync/threads");
    const data = (await resp.json()) as {
      threads: ServerThreadPayload[];
      maxActiveThreads?: unknown;
    };
    const maxActiveThreads =
      typeof data.maxActiveThreads === "number" &&
      Number.isInteger(data.maxActiveThreads) &&
      data.maxActiveThreads > 0
        ? data.maxActiveThreads
        : undefined;
    return {
      threads: data.threads,
      ...(maxActiveThreads !== undefined ? { maxActiveThreads } : {}),
    };
  }

  async getRemoteThread(id: string): Promise<ServerThreadPayload> {
    const resp = await this.request(
      "GET",
      `/api/sync/threads/${encodeURIComponent(id)}`,
    );
    return (await resp.json()) as ServerThreadPayload;
  }

  async putRemoteThread(
    id: string,
    expectedRevision: number,
    payload: ListeningThread,
  ): Promise<ServerThreadPayload> {
    const resp = await this.request(
      "PUT",
      `/api/sync/threads/${encodeURIComponent(id)}`,
      {
        headers: { "If-Match": `"rev-${expectedRevision}"` },
        body: { payload },
      },
    );
    return (await resp.json()) as ServerThreadPayload;
  }

  async deleteRemoteThread(
    id: string,
    expectedRevision?: number,
  ): Promise<void> {
    const headers: Record<string, string> = {};
    if (expectedRevision !== undefined) {
      headers["If-Match"] = `"rev-${expectedRevision}"`;
    }
    await this.request(
      "DELETE",
      `/api/sync/threads/${encodeURIComponent(id)}`,
      { headers },
    );
  }

  private async requestPluginCatalog(
    endpoint: "browse" | "search",
    pluginId: string,
    language: string,
    params: URLSearchParams,
    signal?: AbortSignal,
    opts?: { noCache?: boolean },
  ): Promise<BrowseResponse> {
    const qs = params.toString();
    const path = `/plugins/${encodeURIComponent(pluginId)}/api/${endpoint}${qs ? `?${qs}` : ""}`;
    const headers: Record<string, string> = {
      "X-LongMorse-Language": language,
    };
    if (opts?.noCache) {
      headers["Cache-Control"] = "no-cache";
    }
    const resp = await this.request("GET", path, {
      headers,
      signal,
      cache: opts?.noCache ? "no-cache" : undefined,
    });
    return (await resp.json()) as BrowseResponse;
  }

  async browsePlugin(
    pluginId: string,
    language: string,
    params: URLSearchParams,
    signal?: AbortSignal,
    opts?: { noCache?: boolean },
  ): Promise<BrowseResponse> {
    return this.requestPluginCatalog(
      "browse",
      pluginId,
      language,
      params,
      signal,
      opts,
    );
  }

  async searchPlugin(
    pluginId: string,
    language: string,
    params: URLSearchParams,
    signal?: AbortSignal,
    opts?: { noCache?: boolean },
  ): Promise<BrowseResponse> {
    return this.requestPluginCatalog(
      "search",
      pluginId,
      language,
      params,
      signal,
      opts,
    );
  }

  async fetchPluginOutline(
    pluginId: string,
    workRef: string,
    language: string,
    params: URLSearchParams,
    signal?: AbortSignal,
  ): Promise<WorkOutlineResponse> {
    const qs = params.toString();
    const encodedWorkRef = workRef
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    const path = `/plugins/${encodeURIComponent(pluginId)}/api/outline/${encodedWorkRef}${qs ? `?${qs}` : ""}`;
    const resp = await this.request("GET", path, {
      headers: { "X-LongMorse-Language": language },
      signal,
    });
    return (await resp.json()) as WorkOutlineResponse;
  }

  async fetchPluginContent(
    pluginId: string,
    targetId: string,
    language: string,
    params: URLSearchParams,
    signal?: AbortSignal,
  ): Promise<
    | { kind: "document"; document: LongMorseDocument }
    | { kind: "stream"; contentType: string; buffer: ArrayBuffer }
  > {
    const qs = params.toString();
    const encodedTarget = targetId
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    const path = `/plugins/${encodeURIComponent(pluginId)}/api/content/${encodedTarget}${qs ? `?${qs}` : ""}`;
    const resp = await this.request("GET", path, {
      headers: { "X-LongMorse-Language": language },
      signal,
    });
    const contentType = resp.headers.get("Content-Type") ?? "";
    if (contentType.toLowerCase().includes("application/vnd.longmorse.doc+json")) {
      const document = (await resp.json()) as LongMorseDocument;
      return { kind: "document", document };
    }
    const buffer = await resp.arrayBuffer();
    if (buffer.byteLength > MAX_ARCHIVE_COMPRESSED_BYTES) {
      throw new Error(
        `Content stream exceeded ${MAX_ARCHIVE_COMPRESSED_BYTES} bytes.`,
      );
    }
    return { kind: "stream", contentType, buffer };
  }

  async probeServerReachable(timeoutMs = 2000): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await this.fetchFn(`${this.baseUrl}/healthz`, {
        method: "GET",
        cache: "no-store",
        credentials: "same-origin",
        signal: controller.signal,
      });
      return resp.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async fetchCoreHelp(language: string): Promise<HelpDocument | null> {
    const normalized = (language.split("-")[0] ?? "en").toLowerCase() || "en";
    const candidates = normalized === "en" ? ["en"] : [normalized, "en"];
    for (const tag of candidates) {
      try {
        const resp = await this.fetchFn(`${this.baseUrl}/help/${tag}.json`, {
          cache: "no-cache",
          credentials: "same-origin",
        });
        if (resp.ok) {
          return (await resp.json()) as HelpDocument;
        }
      } catch {
        // Offline or missing bundle; try fallback or return null.
      }
    }
    return null;
  }

  async fetchPluginHelp(
    pluginId: string,
    language: string,
    etag?: string,
    signal?: AbortSignal,
  ): Promise<
    | { status: 304 }
    | { status: 200; etag?: string; doc: HelpDocument }
  > {
    const headers: Record<string, string> = {
      "X-LongMorse-Language": language,
    };
    if (etag) {
      headers["If-None-Match"] = etag;
    }
    const resp = await this.request(
      "GET",
      `/plugins/${encodeURIComponent(pluginId)}/api/help`,
      { headers, signal },
    );
    if (resp.status === 304) {
      return { status: 304 };
    }
    const respEtag = resp.headers.get("ETag") ?? undefined;
    const doc = (await resp.json()) as HelpDocument;
    return {
      status: 200,
      ...(respEtag ? { etag: respEtag } : {}),
      doc,
    };
  }
}
