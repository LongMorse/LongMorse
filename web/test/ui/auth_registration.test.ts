import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { HttpStatusError } from "../../src/adapters/http_client.js";
import {
  NavDrawerController,
  extractAuthToken,
  type NavDrawerCallbacks,
  type NavDrawerState,
} from "../../src/ui/drawer_nav.js";

function makeDrawer(overrides: Partial<NavDrawerCallbacks> = {}) {
  const { document } = parseHTML(`
    <div>
      <div id="backdrop" hidden></div>
      <aside id="drawer" hidden>
        <button id="close-btn" type="button">Close</button>
        <button data-nav-section="library" type="button">Library</button>
        <button data-nav-section="sources" type="button">Sources</button>
        <button data-nav-section="account" type="button">Account</button>
        <button data-nav-section="about" type="button">About</button>
        <div id="panel-library" hidden></div>
        <div id="panel-sources" hidden></div>
        <div id="panel-account" hidden></div>
        <div id="panel-about" hidden></div>
        <div id="nav-admin-footer" hidden><a id="nav-admin-link" href="/admin/">Admin</a></div>
      </aside>
    </div>
  `);
  const closeBtn = document.getElementById("close-btn") as HTMLButtonElement;
  if (typeof closeBtn.focus !== "function") {
    closeBtn.focus = () => {};
  }
  const accountPanel = document.getElementById("panel-account") as HTMLElement;
  const controller = new NavDrawerController(
    {
      drawer: document.getElementById("drawer") as HTMLElement,
      backdrop: document.getElementById("backdrop") as HTMLElement,
      closeBtn,
      tabButtons: [
        ...document.querySelectorAll<HTMLButtonElement>("[data-nav-section]"),
      ],
      panels: {
        library: document.getElementById("panel-library") as HTMLElement,
        sources: document.getElementById("panel-sources") as HTMLElement,
        account: accountPanel,
        about: document.getElementById("panel-about") as HTMLElement,
      },
      navAdminFooter: document.getElementById("nav-admin-footer") as HTMLElement,
    },
    {
      onOpenWork: () => {},
      onDeleteWork: () => {},
      onBrowsePlugin: async () => ({ nodes: [] }),
      onDownloadBrowseNode: async () => {},
      onImportLocalFile: async () => {},
      onLogin: async () => {},
      onLogout: async () => {},
      onChangePassword: async () => {},
      onSyncNow: async () => {},
      ...overrides,
    },
  );
  return { document, accountPanel, controller };
}

function baseState(overrides: Partial<NavDrawerState> = {}): NavDrawerState {
  return {
    plugins: [],
    catalogNodes: [],
    principal: null,
    online: true,
    pendingOutboxCount: 0,
    ...overrides,
  };
}

test("extractAuthToken handles raw tokens and full verify/reset URLs", () => {
  assert.equal(extractAuthToken("  abc123_XYZ-456  ", "verify"), "abc123_XYZ-456");
  assert.equal(
    extractAuthToken("https://longmorse.example/?verify=tok_verify_1", "verify"),
    "tok_verify_1",
  );
  assert.equal(extractAuthToken("/?reset=tok_reset_2", "reset"), "tok_reset_2");
  assert.equal(extractAuthToken("", "verify"), "");
});

test("drawer_nav hides registration tabs when registrationEnabled is false and renders them when true", () => {
  const { accountPanel, controller } = makeDrawer();
  controller.open(baseState({ registrationEnabled: false }), "account");
  assert.equal(accountPanel.querySelectorAll('[role="tab"]').length, 0);

  controller.open(baseState({ registrationEnabled: true }), "account");
  const tabs = [...accountPanel.querySelectorAll('[role="tab"]')].map((b) =>
    b.textContent?.trim(),
  );
  assert.deepEqual(tabs, ["Sign in", "Create account", "Forgot password"]);
});

test("drawer_nav link-opened verify view takes precedence over signed-in session and escapes username", () => {
  let verifiedToken: string | null = null;
  const { accountPanel, controller } = makeDrawer({
    onVerifyEmail: async (tok) => {
      verifiedToken = tok;
    },
  });
  const xssName = `<img src=x onerror="alert(1)">`;
  controller.open(
    baseState({
      principal: { userId: "u1", username: xssName, role: "user" },
      registrationEnabled: true,
      pendingAuthToken: { mode: "verify", token: "tok-from-link" },
    }),
    "account",
  );
  assert.equal(accountPanel.querySelector("img"), null);
  assert.match(accountPanel.textContent ?? "", /switch the active account/i);
  const confirmBtn = [...accountPanel.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === "Confirm email",
  ) as HTMLButtonElement;
  assert.ok(confirmBtn);
  confirmBtn.click();
  assert.equal(verifiedToken, "tok-from-link");
});

test("drawer_nav shows email_not_verified resend guidance on 403 sign-in failure", async () => {
  const { accountPanel, controller } = makeDrawer({
    onLogin: async () => {
      throw new HttpStatusError(403, "email_not_verified", "verify first", "req-1");
    },
  });
  controller.open(baseState({ registrationEnabled: true }), "account");
  const form = accountPanel.querySelector("form") as HTMLFormElement;
  form.dispatchEvent(new (accountPanel.ownerDocument.defaultView!.Event)("submit", { cancelable: true }));
  await new Promise((r) => setTimeout(r, 10));
  assert.match(accountPanel.textContent ?? "", /original password is kept/i);
});

test("drawer_nav create account -> paste verify URL extracts token and shows error guidance on invalid token", async () => {
  const registered: Array<[string, string, string]> = [];
  const verified: string[] = [];
  let failVerify = true;
  const { accountPanel, controller } = makeDrawer({
    onRegister: async (u, p, e) => {
      registered.push([u, p, e]);
    },
    onVerifyEmail: async (tok) => {
      verified.push(tok);
      if (failVerify) {
        throw new HttpStatusError(400, "invalid_or_expired_token", "bad token", "req-2");
      }
    },
  });
  const EventCtor = accountPanel.ownerDocument.defaultView!.Event;
  controller.open(baseState({ registrationEnabled: true }), "account");

  // Switch to Create account tab and submit.
  const createTab = [...accountPanel.querySelectorAll('[role="tab"]')].find(
    (b) => b.textContent?.trim() === "Create account",
  ) as HTMLButtonElement;
  createTab.click();
  (accountPanel.querySelector("#reg-username") as HTMLInputElement).value = "alice";
  (accountPanel.querySelector("#reg-email") as HTMLInputElement).value = "alice@example.com";
  (accountPanel.querySelector("#reg-password") as HTMLInputElement).value = "correct-horse-battery";
  (accountPanel.querySelector("form") as HTMLFormElement).dispatchEvent(new EventCtor("submit", { cancelable: true }));
  await new Promise((r) => setTimeout(r, 10));

  assert.deepEqual(registered, [["alice", "correct-horse-battery", "alice@example.com"]]);
  assert.match(accountPanel.textContent ?? "", /Check your email/i);

  // Paste full verify URL; first submit fails with invalid_or_expired_token.
  (accountPanel.querySelector("#verify-token-input") as HTMLInputElement).value =
    "https://longmorse.example/?verify=tok_from_paste";
  (accountPanel.querySelector("form") as HTMLFormElement).dispatchEvent(new EventCtor("submit", { cancelable: true }));
  await new Promise((r) => setTimeout(r, 10));

  assert.deepEqual(verified, ["tok_from_paste"]);
  assert.match(accountPanel.textContent ?? "", /already verified via the email link/i);

  // Retry succeeds.
  failVerify = false;
  (accountPanel.querySelector("#verify-token-input") as HTMLInputElement).value = "tok_retry";
  (accountPanel.querySelector("form") as HTMLFormElement).dispatchEvent(new EventCtor("submit", { cancelable: true }));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(verified, ["tok_from_paste", "tok_retry"]);
});

test("drawer_nav forgot password -> paste reset URL submits extracted token and returns to Sign in", async () => {
  const requested: string[] = [];
  const confirmed: Array<[string, string]> = [];
  const { accountPanel, controller } = makeDrawer({
    onRequestPasswordReset: async (id) => {
      requested.push(id);
    },
    onConfirmPasswordReset: async (tok, pw) => {
      confirmed.push([tok, pw]);
    },
  });
  const EventCtor = accountPanel.ownerDocument.defaultView!.Event;
  controller.open(baseState({ registrationEnabled: true }), "account");

  const forgotTab = [...accountPanel.querySelectorAll('[role="tab"]')].find(
    (b) => b.textContent?.trim() === "Forgot password",
  ) as HTMLButtonElement;
  forgotTab.click();
  (accountPanel.querySelector("#forgot-identifier") as HTMLInputElement).value = "alice@example.com";
  (accountPanel.querySelector("form") as HTMLFormElement).dispatchEvent(new EventCtor("submit", { cancelable: true }));
  await new Promise((r) => setTimeout(r, 10));

  assert.deepEqual(requested, ["alice@example.com"]);
  assert.match(accountPanel.textContent ?? "", /Check your email/i);

  (accountPanel.querySelector("#reset-token-input") as HTMLInputElement).value = "/?reset=rst_from_paste";
  (accountPanel.querySelector("#reset-new-password") as HTMLInputElement).value = "brand-new-strong-pass";
  (accountPanel.querySelector("form") as HTMLFormElement).dispatchEvent(new EventCtor("submit", { cancelable: true }));
  await new Promise((r) => setTimeout(r, 10));

  assert.deepEqual(confirmed, [["rst_from_paste", "brand-new-strong-pass"]]);
  assert.match(accountPanel.textContent ?? "", /Password updated/i);
  assert.ok(accountPanel.querySelector("#login-username"));
});

test("drawer_nav link-opened reset view hides token input and submits captured token", async () => {
  const confirmed: Array<[string, string]> = [];
  let cleared = false;
  const { accountPanel, controller } = makeDrawer({
    onConfirmPasswordReset: async (tok, pw) => {
      confirmed.push([tok, pw]);
    },
    onClearPendingAuthToken: () => {
      cleared = true;
    },
  });
  const EventCtor = accountPanel.ownerDocument.defaultView!.Event;
  controller.open(
    baseState({
      registrationEnabled: true,
      pendingAuthToken: { mode: "reset", token: "tok_from_reset_link" },
    }),
    "account",
  );

  assert.equal(accountPanel.querySelector("#reset-token-input"), null);
  (accountPanel.querySelector("#reset-link-password") as HTMLInputElement).value = "new-secure-password-1";
  (accountPanel.querySelector("form") as HTMLFormElement).dispatchEvent(new EventCtor("submit", { cancelable: true }));
  await new Promise((r) => setTimeout(r, 10));

  assert.deepEqual(confirmed, [["tok_from_reset_link", "new-secure-password-1"]]);
  assert.equal(cleared, true);
});

test("Issue #32: drawer_nav displays localized error and preserves username on 401 invalid_credentials", async () => {
  const { accountPanel, controller } = makeDrawer({
    onLogin: async () => {
      throw new HttpStatusError(401, "invalid_credentials", "invalid username or password", "req-3");
    },
  });
  const EventCtor = accountPanel.ownerDocument.defaultView!.Event;
  controller.open(baseState({ registrationEnabled: false }), "account");
  (accountPanel.querySelector("#login-username") as HTMLInputElement).value = "alice";
  (accountPanel.querySelector("#login-password") as HTMLInputElement).value = "wrong-password";
  (accountPanel.querySelector("form") as HTMLFormElement).dispatchEvent(new EventCtor("submit", { cancelable: true }));
  await new Promise((r) => setTimeout(r, 10));

  const alertEl = accountPanel.querySelector('[role="alert"]');
  assert.ok(alertEl);
  assert.match(alertEl.textContent ?? "", /Incorrect username or password/i);
  assert.equal((accountPanel.querySelector("#login-username") as HTMLInputElement).value, "alice");
  assert.equal((accountPanel.querySelector('button[type="submit"]') as HTMLButtonElement).disabled, false);
});
