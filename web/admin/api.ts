export class AdminApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly retryAfter?: number,
  ) {
    super(message);
    this.name = "AdminApiError";
  }
}

export interface AdminUser {
  userId: string;
  username: string;
  email?: string;
  emailVerifiedAt?: string;
  role: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface AdminUsersListResult {
  users: AdminUser[];
  currentUsername: string;
}

export interface AdminCleanupStats {
  claimed: number;
  succeeded: number;
  failed: number;
  orphaned: number;
}

export interface AdminDeleteUserResult {
  userId: string;
  cleanup: AdminCleanupStats;
}

export interface AdminResetPasswordResult {
  user: AdminUser;
  sessionCleared: boolean;
}

export interface AdminPluginGrant {
  pluginId: string;
  userId: string;
  username: string;
  note: string;
  grantedAt: string;
}

export interface AdminCleanupJob {
  cleanupId: number;
  pluginId: string;
  userId: string;
  attempts: number;
  nextAttemptAt: string;
  lockedUntil?: string;
  lastError: string;
  createdAt: string;
}

export interface AdminRevokeGrantResult {
  pluginId: string;
  userId: string;
  enqueued: boolean;
  cleanup?: AdminCleanupStats;
  warning?: string;
  job?: AdminCleanupJob;
}

export interface AdminPluginConfig {
  id: string;
  endpoint: string;
  visibility: string;
  enabled: boolean;
}

export interface AdminPluginListResult {
  configured: AdminPluginConfig[];
  orphaned: string[];
}

export interface AdminPluginProbeStatus {
  id: string;
  endpoint: string;
  visibility: string;
  enabled: boolean;
  status: string;
  version?: string;
  error?: string;
}

export interface AdminPluginStatusResult {
  plugins: AdminPluginProbeStatus[];
  allHealthy: boolean;
}

export interface AdminHoneypotBlock {
  ip: string;
  expiresAt: string;
}

export interface AdminAddGrantResponse {
  status: string;
  pluginId: string;
  username: string;
}

export type FetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export class AdminApiClient {
  private readonly fetchFn: FetchLike;

  constructor(fetchFn?: FetchLike) {
    this.fetchFn = fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  }

  private async request<T>(
    method: "GET" | "POST" | "DELETE",
    url: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (method === "POST" || method === "DELETE") {
      headers["X-LongMorse-CSRF"] = "1";
    }
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const resp = await this.fetchFn(url, {
      method,
      headers,
      cache: "no-store",
      credentials: "same-origin",
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    const text = await resp.text();
    let parsed: Record<string, unknown> | null = null;
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
    }

    if (!resp.ok) {
      const errObj =
        parsed && typeof parsed["error"] === "object" && parsed["error"] !== null
          ? (parsed["error"] as Record<string, unknown>)
          : null;
      const code =
        typeof errObj?.["code"] === "string"
          ? errObj["code"]
          : `http_${resp.status}`;
      const msg =
        typeof errObj?.["message"] === "string"
          ? errObj["message"]
          : resp.statusText || `HTTP ${resp.status}`;
      const raRaw = resp.headers?.get("Retry-After");
      const raParsed = raRaw ? Number.parseInt(raRaw, 10) : NaN;
      throw new AdminApiError(
        resp.status,
        code,
        msg,
        Number.isFinite(raParsed) ? raParsed : undefined,
      );
    }

    return (parsed ?? {}) as T;
  }

  listUsers(): Promise<AdminUsersListResult> {
    return this.request("GET", "/admin/api/users");
  }

  async createUser(
    username: string,
    role: string,
    password: string,
    email?: string,
  ): Promise<AdminUser> {
    const body: { username: string; role: string; password: string; email?: string } = {
      username,
      role,
      password,
    };
    const trimmedEmail = email?.trim();
    if (trimmedEmail) {
      body.email = trimmedEmail;
    }
    const res = await this.request<{ user: AdminUser }>("POST", "/admin/api/users", body);
    return res.user;
  }

  async disableUser(username: string): Promise<AdminUser> {
    const res = await this.request<{ user: AdminUser }>(
      "POST",
      `/admin/api/users/${encodeURIComponent(username)}/disable`,
    );
    return res.user;
  }

  async enableUser(username: string): Promise<AdminUser> {
    const res = await this.request<{ user: AdminUser }>(
      "POST",
      `/admin/api/users/${encodeURIComponent(username)}/enable`,
    );
    return res.user;
  }

  deleteUser(username: string): Promise<AdminDeleteUserResult> {
    return this.request(
      "DELETE",
      `/admin/api/users/${encodeURIComponent(username)}`,
    );
  }

  resetPassword(
    username: string,
    password: string,
  ): Promise<AdminResetPasswordResult> {
    return this.request(
      "POST",
      `/admin/api/users/${encodeURIComponent(username)}/reset-password`,
      { password },
    );
  }

  async setUserEmail(username: string, email: string): Promise<AdminUser> {
    const res = await this.request<{ user: AdminUser }>(
      "POST",
      `/admin/api/users/${encodeURIComponent(username)}/set-email`,
      { email },
    );
    return res.user;
  }

  async listGrants(user?: string, plugin?: string): Promise<AdminPluginGrant[]> {
    const params = new URLSearchParams();
    if (user?.trim()) params.set("user", user.trim());
    if (plugin?.trim()) params.set("plugin", plugin.trim());
    const qs = params.toString();
    const url = qs ? `/admin/api/grants?${qs}` : "/admin/api/grants";
    const res = await this.request<{ grants: AdminPluginGrant[] }>("GET", url);
    return res.grants ?? [];
  }

  addGrant(
    pluginId: string,
    username: string,
    note: string,
  ): Promise<AdminAddGrantResponse> {
    return this.request("POST", "/admin/api/grants", {
      pluginId,
      username,
      note,
    });
  }

  revokeGrant(pluginId: string, username: string): Promise<AdminRevokeGrantResult> {
    return this.request(
      "DELETE",
      `/admin/api/grants/${encodeURIComponent(pluginId)}/${encodeURIComponent(username)}`,
    );
  }

  listPlugins(): Promise<AdminPluginListResult> {
    return this.request("GET", "/admin/api/plugins");
  }

  getPluginStatus(): Promise<AdminPluginStatusResult> {
    return this.request("GET", "/admin/api/plugins/status");
  }

  refreshPluginStatus(): Promise<AdminPluginStatusResult> {
    return this.request("POST", "/admin/api/plugins/status/refresh");
  }

  async listCleanup(): Promise<AdminCleanupJob[]> {
    const res = await this.request<{ jobs: AdminCleanupJob[] }>(
      "GET",
      "/admin/api/cleanup",
    );
    return res.jobs ?? [];
  }

  flushCleanup(): Promise<AdminCleanupStats> {
    return this.request("POST", "/admin/api/cleanup/flush");
  }

  async listHoneypotBlocks(): Promise<AdminHoneypotBlock[]> {
    const res = await this.request<{ blocks: AdminHoneypotBlock[] }>(
      "GET",
      "/admin/api/honeypot",
    );
    return res.blocks ?? [];
  }

  clearHoneypotBlocks(ip?: string): Promise<{ deleted: number }> {
    const trimmed = ip?.trim() ?? "";
    const body = trimmed ? { ip: trimmed } : {};
    return this.request("POST", "/admin/api/honeypot/clear", body);
  }
}
