import assert from "node:assert/strict";
import test from "node:test";
import {
  HttpStatusError,
  LongMorseHttpClient,
} from "../../src/adapters/http_client.js";

interface CapturedFetchCall {
  url: string;
  init: RequestInit | undefined;
}

function createCapturingHttpClient(): {
  client: LongMorseHttpClient;
  calls: CapturedFetchCall[];
} {
  const calls: CapturedFetchCall[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({ url, init });
    return new Response(JSON.stringify({ nodes: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  return {
    client: new LongMorseHttpClient({ fetchFn }),
    calls,
  };
}

test("http_client: browsePlugin and searchPlugin send Cache-Control and cache=no-cache only when noCache=true", async () => {
  const { client, calls } = createCapturingHttpClient();

  await client.browsePlugin("epub", "en-US", new URLSearchParams("node=root"));
  await client.browsePlugin(
    "epub",
    "es-ES",
    new URLSearchParams("node=root"),
    undefined,
    { noCache: true },
  );
  await client.searchPlugin("epub", "en-US", new URLSearchParams("q=dante"));
  await client.searchPlugin(
    "epub",
    "fr-FR",
    new URLSearchParams("q=dante"),
    undefined,
    { noCache: true },
  );

  assert.equal(calls.length, 4);

  const browseDefault = calls[0]!;
  assert.equal(browseDefault.url, "/plugins/epub/api/browse?node=root");
  assert.equal(
    (browseDefault.init?.headers as Record<string, string>)["X-LongMorse-Language"],
    "en-US",
  );
  assert.equal(
    "Cache-Control" in (browseDefault.init?.headers as Record<string, string>),
    false,
  );
  assert.equal("cache" in (browseDefault.init ?? {}), false);

  const browseRefresh = calls[1]!;
  assert.equal(browseRefresh.url, "/plugins/epub/api/browse?node=root");
  assert.equal(
    (browseRefresh.init?.headers as Record<string, string>)["X-LongMorse-Language"],
    "es-ES",
  );
  assert.equal(
    (browseRefresh.init?.headers as Record<string, string>)["Cache-Control"],
    "no-cache",
  );
  assert.equal(browseRefresh.init?.cache, "no-cache");

  const searchDefault = calls[2]!;
  assert.equal(searchDefault.url, "/plugins/epub/api/search?q=dante");
  assert.equal(
    (searchDefault.init?.headers as Record<string, string>)["X-LongMorse-Language"],
    "en-US",
  );
  assert.equal(
    "Cache-Control" in (searchDefault.init?.headers as Record<string, string>),
    false,
  );
  assert.equal("cache" in (searchDefault.init ?? {}), false);

  const searchRefresh = calls[3]!;
  assert.equal(searchRefresh.url, "/plugins/epub/api/search?q=dante");
  assert.equal(
    (searchRefresh.init?.headers as Record<string, string>)["X-LongMorse-Language"],
    "fr-FR",
  );
  assert.equal(
    (searchRefresh.init?.headers as Record<string, string>)["Cache-Control"],
    "no-cache",
  );
  assert.equal(searchRefresh.init?.cache, "no-cache");
});

test("http_client: registration and password-reset endpoints send POST with CSRF header", async () => {
  const { client, calls } = createCapturingHttpClient();
  await client.registerAccount("alice", "long-enough-pw", "alice@example.com");
  await client.verifyEmail("tok_verify");
  await client.requestPasswordReset("alice");
  await client.confirmPasswordReset("tok_reset", "new-long-enough-pw");

  assert.equal(calls.length, 4);
  const expected = [
    ["/auth/register", { username: "alice", password: "long-enough-pw", email: "alice@example.com" }],
    ["/auth/verify-email", { token: "tok_verify" }],
    ["/auth/password-reset/request", { identifier: "alice" }],
    ["/auth/password-reset/confirm", { token: "tok_reset", newPassword: "new-long-enough-pw" }],
  ] as const;

  for (let i = 0; i < expected.length; i++) {
    const call = calls[i]!;
    const [path, body] = expected[i]!;
    assert.equal(call.url, path);
    assert.equal(call.init?.method, "POST");
    assert.equal(
      (call.init?.headers as Record<string, string>)["X-LongMorse-CSRF"],
      "1",
    );
    assert.deepEqual(JSON.parse(String(call.init?.body)), body);
  }
});

test("http_client: HttpStatusError parses numeric Retry-After header", async () => {
  const cases: Array<{ header: string | null; want: number | undefined }> = [
    { header: "5", want: 5 },
    { header: "0", want: undefined },
    { header: "-3", want: undefined },
    { header: "Wed, 21 Oct 2026 07:28:00 GMT", want: undefined },
    { header: null, want: undefined },
  ];
  for (const tc of cases) {
    const client = new LongMorseHttpClient({
      fetchFn: async () =>
        new Response(JSON.stringify({ error: { code: "rate_limited", message: "Slow down" } }), {
          status: 429,
          headers: tc.header !== null ? { "Retry-After": tc.header } : undefined,
        }),
    });
    let caught: unknown;
    try {
      await client.fetchPluginOutline("bible", "eng_webu", "en", new URLSearchParams());
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof HttpStatusError);
    assert.equal(caught.status, 429);
    assert.equal(caught.retryAfterSec, tc.want);
  }
});
