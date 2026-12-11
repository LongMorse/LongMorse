function extractURL(input: RequestInfo | URL): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

const blockedFetch: typeof fetch = (input: RequestInfo | URL): Promise<Response> => {
  const url = extractURL(input);
  return Promise.reject(new Error(`Network fetch() is blocked in offline unit tests: ${url}`));
};

Object.defineProperty(globalThis, "fetch", {
  value: blockedFetch,
  writable: true,
  configurable: true,
});

if (typeof globalThis.WebSocket !== "undefined") {
  class BlockedWebSocket {
    constructor(url: string | URL) {
      throw new Error(`Network WebSocket is blocked in offline unit tests: ${String(url)}`);
    }
  }

  Object.defineProperty(globalThis, "WebSocket", {
    value: BlockedWebSocket,
    writable: true,
    configurable: true,
  });
}
