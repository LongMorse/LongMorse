import {
  AdminApiClient,
  AdminApiError,
  type AdminCleanupJob,
  type AdminCleanupStats,
  type AdminHoneypotBlock,
  type AdminPluginConfig,
  type AdminPluginGrant,
  type AdminPluginListResult,
  type AdminPluginProbeStatus,
  type AdminPluginStatusResult,
  type AdminUser,
} from "./api.js";

const MIN_PASSWORD_RUNES = 12;
const MAX_GRANT_NOTE_BYTES = 512;

interface AdminUiState {
  currentUsername: string;
  users: AdminUser[];
  grants: AdminPluginGrant[];
  grantFilterUser: string;
  grantFilterPlugin: string;
  pluginList: AdminPluginListResult;
  pluginStatus: AdminPluginStatusResult | null;
  cleanupJobs: AdminCleanupJob[];
  activeResetUser: string | null;
  activeEmailUser: string | null;
  activeDeleteUser: string | null;
}

function byId<T extends HTMLElement>(doc: Document, id: string): T {
  const el = doc.getElementById(id);
  if (!el) {
    throw new Error(`Missing admin DOM element #${id}`);
  }
  return el as T;
}

function clearChildren(el: HTMLElement): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

function applyAdminTheme(doc: Document): void {
  const view = doc.defaultView;
  const prefersLight = Boolean(
    view &&
      typeof view.matchMedia === "function" &&
      view.matchMedia("(prefers-color-scheme: light)").matches,
  );
  doc.documentElement.dataset["theme"] = prefersLight ? "light" : "dark";
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof AdminApiError) {
    return `${err.code}: ${err.message}`;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return "Request failed.";
}

function isAuthError(err: unknown): boolean {
  return (
    err instanceof AdminApiError && (err.status === 401 || err.status === 403)
  );
}

interface ComboboxHandle {
  sync(): void;
  close(): void;
}

function attachUserCombobox(
  doc: Document,
  input: HTMLInputElement,
  listbox: HTMLElement,
  getUsernames: () => string[],
): ComboboxHandle {
  let isOpen = false;
  let matches: string[] = [];
  let activeIndex = -1;

  function computeMatches(): string[] {
    const query = input.value.trim().toLowerCase();
    const usernames = getUsernames();
    return query === ""
      ? usernames
      : usernames.filter((u) => u.toLowerCase().includes(query));
  }

  function close(): void {
    isOpen = false;
    activeIndex = -1;
    listbox.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    clearChildren(listbox);
  }

  function commitSelection(username: string): void {
    input.value = username;
    close();
  }

  function render(): void {
    if (!isOpen) {
      close();
      return;
    }
    matches = computeMatches();
    clearChildren(listbox);
    listbox.hidden = false;
    input.setAttribute("aria-expanded", "true");

    if (matches.length === 0) {
      activeIndex = -1;
      input.removeAttribute("aria-activedescendant");
      const emptyItem = doc.createElement("li");
      emptyItem.className = "admin-combobox-empty";
      emptyItem.setAttribute("role", "presentation");
      emptyItem.textContent = "No matching users";
      listbox.appendChild(emptyItem);
      return;
    }

    if (activeIndex >= matches.length) {
      activeIndex = -1;
    }

    let activeId: string | null = null;
    for (let i = 0; i < matches.length; i++) {
      const username = matches[i]!;
      const optionId = `${listbox.id}-opt-${i}`;
      const isSelected = i === activeIndex;
      const li = doc.createElement("li");
      li.id = optionId;
      li.className = isSelected
        ? "admin-combobox-option is-active"
        : "admin-combobox-option";
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", isSelected ? "true" : "false");
      li.textContent = username;
      li.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        commitSelection(username);
      });
      li.addEventListener("click", () => {
        commitSelection(username);
      });
      listbox.appendChild(li);
      if (isSelected) {
        activeId = optionId;
      }
    }

    if (activeId) {
      input.setAttribute("aria-activedescendant", activeId);
    } else {
      input.removeAttribute("aria-activedescendant");
    }
  }

  input.addEventListener("focus", () => {
    isOpen = true;
    activeIndex = -1;
    render();
  });

  input.addEventListener("input", () => {
    isOpen = true;
    activeIndex = -1;
    render();
  });

  input.addEventListener("blur", () => {
    close();
  });

  input.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      if (!isOpen) {
        isOpen = true;
        matches = computeMatches();
        activeIndex = matches.length > 0 ? 0 : -1;
      } else if (matches.length > 0) {
        activeIndex = (activeIndex + 1) % matches.length;
      }
      render();
      return;
    }
    if (ev.key === "ArrowUp") {
      ev.preventDefault();
      if (!isOpen) {
        isOpen = true;
        matches = computeMatches();
        activeIndex = matches.length - 1;
      } else if (matches.length > 0) {
        activeIndex = (activeIndex - 1 + matches.length) % matches.length;
      }
      render();
      return;
    }
    if (ev.key === "Enter") {
      if (isOpen && activeIndex >= 0 && matches[activeIndex] !== undefined) {
        ev.preventDefault();
        commitSelection(matches[activeIndex]!);
      }
      return;
    }
    if (ev.key === "Escape" && isOpen) {
      ev.preventDefault();
      close();
    }
  });

  return {
    sync(): void {
      if (isOpen) {
        render();
      }
    },
    close,
  };
}

function getSelectValue(select: HTMLSelectElement): string {
  const selectedOpt = [...select.options].find((opt) => opt.selected);
  if (selectedOpt) {
    return selectedOpt.value;
  }
  return typeof select.value === "string" ? select.value : "";
}

function setSelectOptions(
  doc: Document,
  select: HTMLSelectElement,
  items: ReadonlyArray<{ value: string; label: string; disabled?: boolean }>,
  selectedValue: string,
): void {
  clearChildren(select);
  let targetOption: HTMLOptionElement | null = null;
  for (const item of items) {
    const opt = doc.createElement("option");
    opt.value = item.value;
    opt.textContent = item.label;
    if (item.disabled) {
      opt.disabled = true;
    }
    select.appendChild(opt);
    if (item.value === selectedValue) {
      targetOption = opt;
    }
  }
  if (targetOption) {
    targetOption.selected = true;
  }
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export async function mountAdminApp(
  doc: Document,
  api: AdminApiClient = new AdminApiClient(),
): Promise<void> {
  applyAdminTheme(doc);

  const state: AdminUiState = {
    currentUsername: "",
    users: [],
    grants: [],
    grantFilterUser: "",
    grantFilterPlugin: "",
    pluginList: { configured: [], orphaned: [] },
    pluginStatus: null,
    cleanupJobs: [],
    activeResetUser: null,
    activeEmailUser: null,
    activeDeleteUser: null,
  };

  const currentUserEl = byId<HTMLElement>(doc, "admin-current-user");
  const refreshAllBtn = byId<HTMLButtonElement>(doc, "admin-refresh-all-btn");
  const authBanner = byId<HTMLElement>(doc, "admin-auth-banner");
  const authMsgEl = byId<HTMLElement>(doc, "admin-auth-msg");
  const statusBanner = byId<HTMLElement>(doc, "admin-status-banner");
  const statusMsgEl = byId<HTMLElement>(doc, "admin-status-msg");
  const statusDismissBtn = byId<HTMLButtonElement>(
    doc,
    "admin-status-dismiss-btn",
  );

  const usersErrEl = byId<HTMLElement>(doc, "users-section-error");
  const createUserForm = byId<HTMLFormElement>(doc, "create-user-form");
  const createUsernameInput = byId<HTMLInputElement>(
    doc,
    "create-user-username",
  );
  const createEmailInput = byId<HTMLInputElement>(doc, "create-user-email");
  const createRoleSelect = byId<HTMLSelectElement>(doc, "create-user-role");
  const createPasswordInput = byId<HTMLInputElement>(
    doc,
    "create-user-password",
  );
  const usersTbody = byId<HTMLElement>(doc, "users-tbody");

  const grantsErrEl = byId<HTMLElement>(doc, "grants-section-error");
  const grantsFilterForm = byId<HTMLFormElement>(doc, "grants-filter-form");
  const filterGrantUser = byId<HTMLInputElement>(doc, "filter-grant-user");
  const filterGrantUserListbox = byId<HTMLElement>(
    doc,
    "filter-grant-user-listbox",
  );
  const filterGrantPlugin = byId<HTMLSelectElement>(doc, "filter-grant-plugin");
  const addGrantForm = byId<HTMLFormElement>(doc, "add-grant-form");
  const addGrantPlugin = byId<HTMLSelectElement>(doc, "add-grant-plugin");
  const addGrantUser = byId<HTMLInputElement>(doc, "add-grant-user");
  const addGrantUserListbox = byId<HTMLElement>(doc, "add-grant-user-listbox");
  const addGrantNote = byId<HTMLInputElement>(doc, "add-grant-note");
  const addGrantSubmitBtn = byId<HTMLButtonElement>(
    doc,
    "add-grant-submit-btn",
  );
  const grantsTbody = byId<HTMLElement>(doc, "grants-tbody");

  const getUsernames = (): string[] => state.users.map((u) => u.username);
  const filterUserCombobox = attachUserCombobox(
    doc,
    filterGrantUser,
    filterGrantUserListbox,
    getUsernames,
  );
  const addUserCombobox = attachUserCombobox(
    doc,
    addGrantUser,
    addGrantUserListbox,
    getUsernames,
  );

  const pluginsErrEl = byId<HTMLElement>(doc, "plugins-section-error");
  const refreshPluginsBtn = byId<HTMLButtonElement>(doc, "refresh-plugins-btn");
  const pluginsTbody = byId<HTMLElement>(doc, "plugins-tbody");
  const orphanedPluginsList = byId<HTMLElement>(doc, "orphaned-plugins-list");

  const cleanupErrEl = byId<HTMLElement>(doc, "cleanup-section-error");
  const flushCleanupBtn = byId<HTMLButtonElement>(doc, "flush-cleanup-btn");
  const cleanupStatsSummary = byId<HTMLElement>(doc, "cleanup-stats-summary");
  const cleanupTbody = byId<HTMLElement>(doc, "cleanup-tbody");

  function setStatus(message: string | null): void {
    if (!message) {
      statusMsgEl.textContent = "";
      statusBanner.hidden = true;
      return;
    }
    statusMsgEl.textContent = message;
    statusBanner.hidden = false;
  }

  function showAuthPrompt(message: string): void {
    authMsgEl.textContent = message;
    authBanner.hidden = false;
  }

  function setSectionError(el: HTMLElement, err: unknown): void {
    if (!err) {
      el.textContent = "";
      el.hidden = true;
      return;
    }
    if (isAuthError(err)) {
      showAuthPrompt(formatErrorMessage(err));
    }
    el.textContent = formatErrorMessage(err);
    el.hidden = false;
  }

  function appendCell(row: HTMLTableRowElement, text: string): void {
    const td = doc.createElement("td");
    td.textContent = text;
    row.appendChild(td);
  }

  function formatStats(stats: AdminCleanupStats): string {
    return `Claimed: ${stats.claimed}, Succeeded: ${stats.succeeded}, Failed: ${stats.failed}, Orphaned: ${stats.orphaned}`;
  }

  function formatCreatedAt(raw: string): string {
    const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(raw);
    if (m) {
      return `${m[1]} ${m[2]}`;
    }
    return raw.replace("T", " ");
  }

  function renderUsers(): void {
    currentUserEl.textContent = state.currentUsername
      ? `Signed in: ${state.currentUsername}`
      : "Signed in: unknown";
    clearChildren(usersTbody);

    if (state.users.length === 0) {
      const tr = doc.createElement("tr");
      const td = doc.createElement("td");
      td.colSpan = 6;
      td.textContent = "No users found.";
      tr.appendChild(td);
      usersTbody.appendChild(tr);
      filterUserCombobox.sync();
      addUserCombobox.sync();
      return;
    }

    for (const u of state.users) {
      const tr = doc.createElement("tr");
      const isSelf =
        state.currentUsername !== "" && u.username === state.currentUsername;

      appendCell(tr, isSelf ? `${u.username} (current user)` : u.username);
      appendCell(tr, u.email ?? "");
      appendCell(tr, u.role);
      appendCell(tr, u.status);
      appendCell(tr, formatCreatedAt(u.createdAt));

      const actionTd = doc.createElement("td");
      const actions = doc.createElement("div");
      actions.className = "banner-actions";

      const toggleBtn = doc.createElement("button");
      toggleBtn.type = "button";
      const isInactive = u.status !== "active";
      toggleBtn.textContent = isInactive ? "Enable" : "Disable";
      if (!isInactive && isSelf) {
        toggleBtn.disabled = true;
        toggleBtn.title = "Cannot disable current signed-in admin via Web UI";
      }
      toggleBtn.addEventListener("click", () => {
        void (async () => {
          setSectionError(usersErrEl, null);
          try {
            const updated = isInactive
              ? await api.enableUser(u.username)
              : await api.disableUser(u.username);
            setStatus(
              `User "${updated.username}" is now ${updated.status}.`,
            );
            await refreshUsers();
          } catch (err) {
            setSectionError(usersErrEl, err);
          }
        })();
      });
      actions.appendChild(toggleBtn);

      const emailBtn = doc.createElement("button");
      emailBtn.type = "button";
      emailBtn.textContent = "Set Email";
      emailBtn.addEventListener("click", () => {
        state.activeResetUser = null;
        state.activeDeleteUser = null;
        state.activeEmailUser =
          state.activeEmailUser === u.username ? null : u.username;
        renderUsers();
      });
      actions.appendChild(emailBtn);

      const resetBtn = doc.createElement("button");
      resetBtn.type = "button";
      resetBtn.textContent = "Reset Password";
      resetBtn.addEventListener("click", () => {
        state.activeEmailUser = null;
        state.activeDeleteUser = null;
        state.activeResetUser =
          state.activeResetUser === u.username ? null : u.username;
        renderUsers();
      });
      actions.appendChild(resetBtn);

      const deleteBtn = doc.createElement("button");
      deleteBtn.type = "button";
      deleteBtn.className = "admin-danger-btn";
      deleteBtn.textContent = "Delete";
      if (isSelf) {
        deleteBtn.disabled = true;
        deleteBtn.title = "Cannot delete current signed-in admin via Web UI";
      }
      deleteBtn.addEventListener("click", () => {
        state.activeEmailUser = null;
        state.activeResetUser = null;
        state.activeDeleteUser =
          state.activeDeleteUser === u.username ? null : u.username;
        renderUsers();
      });
      actions.appendChild(deleteBtn);

      actionTd.appendChild(actions);
      tr.appendChild(actionTd);
      usersTbody.appendChild(tr);

      if (state.activeEmailUser === u.username) {
        usersTbody.appendChild(renderInlineEmailRow(u));
      }
      if (state.activeResetUser === u.username) {
        usersTbody.appendChild(renderInlineResetRow(u));
      }
      if (state.activeDeleteUser === u.username) {
        usersTbody.appendChild(renderInlineDeleteRow(u));
      }
    }
    filterUserCombobox.sync();
    addUserCombobox.sync();
  }

  function renderInlineEmailRow(u: AdminUser): HTMLTableRowElement {
    const tr = doc.createElement("tr");
    const td = doc.createElement("td");
    td.colSpan = 6;

    const form = doc.createElement("form");
    form.className = "admin-inline-box";

    const lbl = doc.createElement("label");
    const inputId = `set-email-${u.username}`;
    lbl.htmlFor = inputId;
    lbl.textContent = `Email for ${u.username} (leave blank to clear):`;

    const input = doc.createElement("input");
    input.id = inputId;
    input.type = "email";
    input.value = u.email ?? "";
    input.autocomplete = "email";

    const submitBtn = doc.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "primary-btn";
    submitBtn.textContent = "Save Email";

    const cancelBtn = doc.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = "Cancel";
    cancelBtn.addEventListener("click", () => {
      state.activeEmailUser = null;
      renderUsers();
    });

    form.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        state.activeEmailUser = null;
        renderUsers();
      }
    });

    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      void (async () => {
        setSectionError(usersErrEl, null);
        try {
          const updated = await api.setUserEmail(u.username, input.value.trim());
          state.activeEmailUser = null;
          setStatus(
            updated.email
              ? `Email updated for "${updated.username}".`
              : `Email cleared for "${updated.username}".`,
          );
          await refreshUsers();
        } catch (err) {
          setSectionError(usersErrEl, err);
        }
      })();
    });

    form.append(lbl, input, submitBtn, cancelBtn);
    td.appendChild(form);
    tr.appendChild(td);
    return tr;
  }

  function renderInlineResetRow(u: AdminUser): HTMLTableRowElement {
    const tr = doc.createElement("tr");
    const td = doc.createElement("td");
    td.colSpan = 6;

    const form = doc.createElement("form");
    form.className = "admin-inline-box";

    const lbl = doc.createElement("label");
    const inputId = `reset-pw-${u.username}`;
    lbl.htmlFor = inputId;
    lbl.textContent = `New password for ${u.username} (min ${MIN_PASSWORD_RUNES} chars):`;

    const input = doc.createElement("input");
    input.id = inputId;
    input.type = "password";
    input.minLength = MIN_PASSWORD_RUNES;
    input.required = true;
    input.autocomplete = "new-password";

    const submitBtn = doc.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "primary-btn";
    submitBtn.textContent = "Confirm Reset";

    const cancelBtn = doc.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = "Cancel";
    cancelBtn.addEventListener("click", () => {
      state.activeResetUser = null;
      renderUsers();
    });

    form.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        state.activeResetUser = null;
        renderUsers();
      }
    });

    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      void (async () => {
        setSectionError(usersErrEl, null);
        const pw = input.value;
        if ([...pw].length < MIN_PASSWORD_RUNES) {
          setSectionError(
            usersErrEl,
            new Error(
              `Password must be at least ${MIN_PASSWORD_RUNES} characters.`,
            ),
          );
          return;
        }
        try {
          const res = await api.resetPassword(u.username, pw);
          state.activeResetUser = null;
          if (res.sessionCleared) {
            showAuthPrompt(
              `Password updated for ${res.user.username} and your admin session was cleared. Sign in again to continue.`,
            );
            return;
          }
          setStatus(`Password reset for "${res.user.username}".`);
          await refreshUsers();
        } catch (err) {
          setSectionError(usersErrEl, err);
        }
      })();
    });

    form.append(lbl, input, submitBtn, cancelBtn);
    td.appendChild(form);
    tr.appendChild(td);
    return tr;
  }

  function renderInlineDeleteRow(u: AdminUser): HTMLTableRowElement {
    const tr = doc.createElement("tr");
    const td = doc.createElement("td");
    td.colSpan = 5;

    const box = doc.createElement("div");
    box.className = "admin-inline-box";

    const msg = doc.createElement("span");
    msg.textContent = `Delete account "${u.username}" and enqueue plugin cleanup?`;

    const confirmBtn = doc.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = "admin-danger-btn";
    confirmBtn.textContent = "Confirm Delete";
    confirmBtn.addEventListener("click", () => {
      void (async () => {
        setSectionError(usersErrEl, null);
        try {
          const res = await api.deleteUser(u.username);
          state.activeDeleteUser = null;
          setStatus(
            `Deleted "${u.username}". ${formatStats(res.cleanup)}.`,
          );
          await Promise.allSettled([
            refreshUsers(),
            refreshGrants(),
            refreshCleanup(),
          ]);
        } catch (err) {
          setSectionError(usersErrEl, err);
        }
      })();
    });

    const cancelBtn = doc.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = "Cancel";
    cancelBtn.addEventListener("click", () => {
      state.activeDeleteUser = null;
      renderUsers();
    });

    box.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        state.activeDeleteUser = null;
        renderUsers();
      }
    });

    box.append(msg, confirmBtn, cancelBtn);
    td.appendChild(box);
    tr.appendChild(td);
    return tr;
  }

  function getAdminGatedPluginIds(): string[] {
    return [
      ...new Set(
        state.pluginList.configured
          .filter((p) => p.visibility === "admin-gated")
          .map((p) => p.id),
      ),
    ].sort((a, b) => a.localeCompare(b));
  }

  function renderGrantPluginSelects(): void {
    const adminGatedIds = getAdminGatedPluginIds();
    const prevAdd = getSelectValue(addGrantPlugin);
    if (adminGatedIds.length === 0) {
      setSelectOptions(
        doc,
        addGrantPlugin,
        [
          {
            value: "",
            label: "No admin-gated plugins configured",
            disabled: true,
          },
        ],
        "",
      );
      addGrantPlugin.disabled = true;
      addGrantSubmitBtn.disabled = true;
    } else {
      const nextAdd = adminGatedIds.includes(prevAdd)
        ? prevAdd
        : adminGatedIds[0]!;
      setSelectOptions(
        doc,
        addGrantPlugin,
        adminGatedIds.map((id) => ({ value: id, label: id })),
        nextAdd,
      );
      addGrantPlugin.disabled = false;
      addGrantSubmitBtn.disabled = false;
    }

    const filterIds = [
      ...new Set(
        [
          ...adminGatedIds,
          ...state.pluginList.orphaned,
          ...state.grants.map((g) => g.pluginId),
          ...(state.grantFilterPlugin ? [state.grantFilterPlugin] : []),
        ].filter((id) => id !== ""),
      ),
    ].sort((a, b) => a.localeCompare(b));
    const prevFilter = getSelectValue(filterGrantPlugin) || state.grantFilterPlugin;
    const nextFilter = filterIds.includes(prevFilter) ? prevFilter : "";
    setSelectOptions(
      doc,
      filterGrantPlugin,
      [
        { value: "", label: "All plugins" },
        ...filterIds.map((id) => ({ value: id, label: id })),
      ],
      nextFilter,
    );
  }

  function renderGrants(): void {
    renderGrantPluginSelects();
    clearChildren(grantsTbody);
    if (state.grants.length === 0) {
      const tr = doc.createElement("tr");
      const td = doc.createElement("td");
      td.colSpan = 6;
      td.textContent = "No plugin grants found.";
      tr.appendChild(td);
      grantsTbody.appendChild(tr);
      return;
    }

    for (const g of state.grants) {
      const tr = doc.createElement("tr");
      appendCell(tr, g.pluginId);
      appendCell(tr, g.username);
      appendCell(tr, g.note);
      appendCell(tr, g.grantedAt);

      const actionTd = doc.createElement("td");
      const revokeBtn = doc.createElement("button");
      revokeBtn.type = "button";
      revokeBtn.textContent = "Revoke";
      revokeBtn.addEventListener("click", () => {
        void (async () => {
          setSectionError(grantsErrEl, null);
          try {
            const res = await api.revokeGrant(g.pluginId, g.username);
            const parts = [
              `Revoked "${g.pluginId}" from "${g.username}".`,
            ];
            if (res.cleanup) {
              parts.push(formatStats(res.cleanup));
            }
            if (res.warning) {
              parts.push(res.warning);
            }
            setStatus(parts.join(" "));
            await Promise.allSettled([refreshGrants(), refreshCleanup()]);
          } catch (err) {
            setSectionError(grantsErrEl, err);
          }
        })();
      });
      actionTd.appendChild(revokeBtn);
      tr.appendChild(actionTd);
      grantsTbody.appendChild(tr);
    }
  }

  function renderPlugins(): void {
    clearChildren(pluginsTbody);
    const rows: Array<{ cfg: AdminPluginConfig; probe?: AdminPluginProbeStatus }> =
      state.pluginStatus?.plugins.length
        ? state.pluginStatus.plugins.map((p) => ({ cfg: p, probe: p }))
        : state.pluginList.configured.map((cfg) => ({ cfg }));

    if (rows.length === 0) {
      const tr = doc.createElement("tr");
      const td = doc.createElement("td");
      td.colSpan = 7;
      td.textContent = "No plugins configured.";
      tr.appendChild(td);
      pluginsTbody.appendChild(tr);
    } else {
      for (const { cfg, probe } of rows) {
        const tr = doc.createElement("tr");
        appendCell(tr, cfg.id);
        appendCell(tr, cfg.endpoint);
        appendCell(tr, cfg.visibility);
        appendCell(tr, cfg.enabled ? "yes" : "no");
        appendCell(tr, probe?.status ?? "unknown");
        appendCell(tr, probe?.version ?? "");
        appendCell(tr, probe?.error ?? "");
        pluginsTbody.appendChild(tr);
      }
    }

    clearChildren(orphanedPluginsList);
    if (state.pluginList.orphaned.length === 0) {
      const li = doc.createElement("li");
      li.textContent = "None.";
      orphanedPluginsList.appendChild(li);
    } else {
      for (const id of state.pluginList.orphaned) {
        const li = doc.createElement("li");
        li.textContent = id;
        orphanedPluginsList.appendChild(li);
      }
    }
    renderGrantPluginSelects();
  }

  function renderCleanup(): void {
    clearChildren(cleanupTbody);
    if (state.cleanupJobs.length === 0) {
      const tr = doc.createElement("tr");
      const td = doc.createElement("td");
      td.colSpan = 6;
      td.textContent = "No pending cleanup jobs.";
      tr.appendChild(td);
      cleanupTbody.appendChild(tr);
      return;
    }

    for (const j of state.cleanupJobs) {
      const tr = doc.createElement("tr");
      appendCell(tr, String(j.cleanupId));
      appendCell(tr, j.pluginId);
      appendCell(tr, j.userId);
      appendCell(tr, String(j.attempts));
      appendCell(tr, j.nextAttemptAt);
      appendCell(tr, j.lastError);
      cleanupTbody.appendChild(tr);
    }
  }

  async function refreshUsers(): Promise<void> {
    const res = await api.listUsers();
    state.users = res.users ?? [];
    state.currentUsername = res.currentUsername ?? "";
    renderUsers();
  }

  async function refreshGrants(): Promise<void> {
    state.grants = await api.listGrants(
      state.grantFilterUser,
      state.grantFilterPlugin,
    );
    renderGrants();
  }

  async function refreshPlugins(refreshStatus = false): Promise<void> {
    const [listRes, statusRes] = await Promise.allSettled([
      api.listPlugins(),
      refreshStatus ? api.refreshPluginStatus() : api.getPluginStatus(),
    ]);
    let firstErr: unknown = null;
    if (listRes.status === "fulfilled") {
      state.pluginList = listRes.value;
    } else {
      firstErr = listRes.reason;
    }
    if (statusRes.status === "fulfilled") {
      state.pluginStatus = statusRes.value;
    } else if (!firstErr) {
      firstErr = statusRes.reason;
    }
    renderPlugins();
    if (firstErr) {
      throw firstErr;
    }
  }

  async function refreshCleanup(): Promise<void> {
    state.cleanupJobs = await api.listCleanup();
    renderCleanup();
  }

  async function loadAll(): Promise<void> {
    authBanner.hidden = true;
    const [usersRes, grantsRes, pluginsRes, cleanupRes] =
      await Promise.allSettled([
        refreshUsers(),
        refreshGrants(),
        refreshPlugins(false),
        refreshCleanup(),
      ]);

    setSectionError(
      usersErrEl,
      usersRes.status === "rejected" ? usersRes.reason : null,
    );
    setSectionError(
      grantsErrEl,
      grantsRes.status === "rejected" ? grantsRes.reason : null,
    );
    setSectionError(
      pluginsErrEl,
      pluginsRes.status === "rejected" ? pluginsRes.reason : null,
    );
    setSectionError(
      cleanupErrEl,
      cleanupRes.status === "rejected" ? cleanupRes.reason : null,
    );
  }

  statusDismissBtn.addEventListener("click", () => setStatus(null));

  refreshAllBtn.addEventListener("click", () => {
    void loadAll();
  });

  createUserForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    void (async () => {
      setSectionError(usersErrEl, null);
      const pw = createPasswordInput.value;
      if ([...pw].length < MIN_PASSWORD_RUNES) {
        setSectionError(
          usersErrEl,
          new Error(`Password must be at least ${MIN_PASSWORD_RUNES} characters.`),
        );
        return;
      }
      try {
        const created = await api.createUser(
          createUsernameInput.value,
          createRoleSelect.value,
          pw,
          createEmailInput.value.trim(),
        );
        createUsernameInput.value = "";
        createEmailInput.value = "";
        createPasswordInput.value = "";
        setStatus(`Created user "${created.username}".`);
        await refreshUsers();
      } catch (err) {
        setSectionError(usersErrEl, err);
      }
    })();
  });

  grantsFilterForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    filterUserCombobox.close();
    void (async () => {
      setSectionError(grantsErrEl, null);
      state.grantFilterUser = filterGrantUser.value.trim();
      state.grantFilterPlugin = getSelectValue(filterGrantPlugin).trim();
      try {
        await refreshGrants();
      } catch (err) {
        setSectionError(grantsErrEl, err);
      }
    })();
  });

  addGrantForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    addUserCombobox.close();
    void (async () => {
      setSectionError(grantsErrEl, null);
      const pluginId = getSelectValue(addGrantPlugin).trim();
      const adminGatedIds = getAdminGatedPluginIds();
      if (!pluginId || !adminGatedIds.includes(pluginId)) {
        setSectionError(
          grantsErrEl,
          new Error("Select a configured admin-gated plugin."),
        );
        return;
      }
      const username = addGrantUser.value.trim();
      if (!username || !state.users.some((u) => u.username === username)) {
        setSectionError(
          grantsErrEl,
          new Error("Select an existing username from the list."),
        );
        return;
      }
      const note = addGrantNote.value;
      if (utf8ByteLength(note) > MAX_GRANT_NOTE_BYTES) {
        setSectionError(
          grantsErrEl,
          new Error(`Grant note must be at most ${MAX_GRANT_NOTE_BYTES} bytes.`),
        );
        return;
      }
      try {
        const added = await api.addGrant(pluginId, username, note);
        addGrantNote.value = "";
        setStatus(`Granted "${added.pluginId}" to "${added.username}".`);
        await refreshGrants();
      } catch (err) {
        setSectionError(grantsErrEl, err);
      }
    })();
  });

  refreshPluginsBtn.addEventListener("click", () => {
    void (async () => {
      setSectionError(pluginsErrEl, null);
      try {
        await refreshPlugins(true);
        setStatus("Reloaded plugins.json and refreshed plugin status.");
      } catch (err) {
        setSectionError(pluginsErrEl, err);
      }
    })();
  });

  flushCleanupBtn.addEventListener("click", () => {
    void (async () => {
      setSectionError(cleanupErrEl, null);
      try {
        const stats = await api.flushCleanup();
        cleanupStatsSummary.textContent = formatStats(stats);
        cleanupStatsSummary.hidden = false;
        setStatus(`Cleanup flush complete. ${formatStats(stats)}.`);
        await refreshCleanup();
      } catch (err) {
        setSectionError(cleanupErrEl, err);
      }
    })();
  });

  // Lazy-loaded Honeypot Blocks modal: never fetched during loadAll().
  const openHoneypotBtn = byId<HTMLButtonElement>(doc, "open-honeypot-modal-btn");
  const honeypotBackdrop = byId<HTMLElement>(doc, "honeypot-modal-backdrop");
  const honeypotModal = byId<HTMLElement>(doc, "honeypot-modal");
  const honeypotCloseBtn = byId<HTMLButtonElement>(doc, "honeypot-modal-close-btn");
  const honeypotRefreshBtn = byId<HTMLButtonElement>(doc, "honeypot-refresh-btn");
  const honeypotClearAllBtn = byId<HTMLButtonElement>(doc, "honeypot-clear-all-btn");
  const honeypotErrEl = byId<HTMLElement>(doc, "honeypot-modal-error");
  const honeypotEmptyNote = byId<HTMLElement>(doc, "honeypot-empty-note");
  const honeypotTable = byId<HTMLElement>(doc, "honeypot-table");
  const honeypotTbody = byId<HTMLElement>(doc, "honeypot-tbody");

  function renderHoneypotBlocks(blocks: AdminHoneypotBlock[]): void {
    clearChildren(honeypotTbody);
    if (blocks.length === 0) {
      honeypotEmptyNote.hidden = false;
      honeypotTable.hidden = true;
      return;
    }
    honeypotEmptyNote.hidden = true;
    honeypotTable.hidden = false;
    for (const blk of blocks) {
      const tr = doc.createElement("tr");
      const ipTd = doc.createElement("td");
      ipTd.textContent = blk.ip;
      const expTd = doc.createElement("td");
      expTd.textContent = blk.expiresAt;
      const actTd = doc.createElement("td");
      const unblockBtn = doc.createElement("button");
      unblockBtn.type = "button";
      unblockBtn.className = "secondary-btn";
      unblockBtn.textContent = "Unblock";
      unblockBtn.addEventListener("click", () => {
        void (async () => {
          setSectionError(honeypotErrEl, null);
          try {
            await api.clearHoneypotBlocks(blk.ip);
            setStatus(`Unblocked IP "${blk.ip}".`);
            await refreshHoneypot();
          } catch (err) {
            setSectionError(honeypotErrEl, err);
          }
        })();
      });
      actTd.appendChild(unblockBtn);
      tr.append(ipTd, expTd, actTd);
      honeypotTbody.appendChild(tr);
    }
  }

  async function refreshHoneypot(): Promise<void> {
    const blocks = await api.listHoneypotBlocks();
    renderHoneypotBlocks(blocks);
  }

  function closeHoneypotModal(): void {
    honeypotBackdrop.hidden = true;
    openHoneypotBtn.focus();
  }

  openHoneypotBtn.addEventListener("click", () => {
    setSectionError(honeypotErrEl, null);
    honeypotBackdrop.hidden = false;
    honeypotModal.focus();
    void (async () => {
      try {
        await refreshHoneypot();
      } catch (err) {
        setSectionError(honeypotErrEl, err);
      }
    })();
  });

  honeypotCloseBtn.addEventListener("click", closeHoneypotModal);
  honeypotBackdrop.addEventListener("click", (ev) => {
    if (ev.target === honeypotBackdrop) {
      closeHoneypotModal();
    }
  });
  doc.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && !honeypotBackdrop.hidden) {
      ev.preventDefault();
      closeHoneypotModal();
    }
  });

  honeypotRefreshBtn.addEventListener("click", () => {
    void (async () => {
      setSectionError(honeypotErrEl, null);
      try {
        await refreshHoneypot();
        setStatus("Refreshed honeypot blocks.");
      } catch (err) {
        setSectionError(honeypotErrEl, err);
      }
    })();
  });

  honeypotClearAllBtn.addEventListener("click", () => {
    void (async () => {
      setSectionError(honeypotErrEl, null);
      try {
        const res = await api.clearHoneypotBlocks();
        setStatus(`Cleared ${res.deleted} honeypot block(s).`);
        await refreshHoneypot();
      } catch (err) {
        setSectionError(honeypotErrEl, err);
      }
    })();
  });

  renderGrantPluginSelects();
  await loadAll();
}

if (typeof document !== "undefined") {
  void mountAdminApp(document, new AdminApiClient());
}
