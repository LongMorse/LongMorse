export type WakeLockStatus = "active" | "released" | "denied" | "unsupported";

export interface WakeLockController {
  readonly status: WakeLockStatus;
  sync(isPlaying: boolean): Promise<WakeLockStatus>;
  release(): Promise<void>;
  dispose(): void;
}

function hasWakeLockSupport(): boolean {
  return (
    typeof navigator !== "undefined" &&
    "wakeLock" in navigator &&
    navigator.wakeLock !== undefined
  );
}

export function createWakeLockController(
  onStatusChange: (status: WakeLockStatus, detail?: string) => void,
): WakeLockController {
  let desiredPlaying = false;
  let disposed = false;
  let requestEpoch = 0;
  let sentinel: WakeLockSentinel | null = null;
  let currentStatus: WakeLockStatus = hasWakeLockSupport()
    ? "released"
    : "unsupported";

  const setStatus = (nextStatus: WakeLockStatus, detail?: string): void => {
    if (currentStatus === nextStatus && detail === undefined) {
      return;
    }
    currentStatus = nextStatus;
    onStatusChange(nextStatus, detail);
  };

  const handleSentinelRelease = (): void => {
    const active = sentinel;
    sentinel = null;
    if (active) {
      active.removeEventListener("release", handleSentinelRelease);
    }
    if (!disposed) {
      setStatus("released");
    }
  };

  const releaseSentinel = async (): Promise<void> => {
    const active = sentinel;
    sentinel = null;
    if (!active) {
      return;
    }
    active.removeEventListener("release", handleSentinelRelease);
    try {
      if (!active.released) {
        await active.release();
      }
    } catch {
      // Ignore wake lock release errors on backgrounded tabs.
    }
  };

  const reconcile = async (): Promise<WakeLockStatus> => {
    if (disposed) {
      return currentStatus;
    }

    if (!hasWakeLockSupport()) {
      setStatus("unsupported");
      return "unsupported";
    }

    const shouldHold =
      desiredPlaying && document.visibilityState === "visible";

    if (!shouldHold) {
      requestEpoch += 1;
      await releaseSentinel();
      if (!disposed) {
        setStatus("released");
      }
      return currentStatus;
    }

    if (sentinel && !sentinel.released) {
      setStatus("active");
      return "active";
    }

    const myEpoch = ++requestEpoch;
    try {
      const acquired = await navigator.wakeLock.request("screen");
      if (
        disposed ||
        myEpoch !== requestEpoch ||
        !desiredPlaying ||
        document.visibilityState !== "visible"
      ) {
        acquired.release().catch(() => {});
        if (!disposed && currentStatus !== "denied") {
          setStatus("released");
        }
        return currentStatus;
      }

      sentinel = acquired;
      acquired.addEventListener("release", handleSentinelRelease);
      setStatus("active");
      return "active";
    } catch (error) {
      const detail =
        error instanceof Error ? error.message : "Wake lock request denied.";
      if (!disposed) {
        setStatus("denied", detail);
      }
      return "denied";
    }
  };

  const handleVisibilityChange = (): void => {
    if (!disposed && desiredPlaying && document.visibilityState === "visible") {
      void reconcile();
    }
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }

  return {
    get status(): WakeLockStatus {
      return currentStatus;
    },

    async sync(isPlaying: boolean): Promise<WakeLockStatus> {
      desiredPlaying = isPlaying;
      return reconcile();
    },

    async release(): Promise<void> {
      desiredPlaying = false;
      requestEpoch += 1;
      await releaseSentinel();
      if (!disposed && hasWakeLockSupport()) {
        setStatus("released");
      }
    },

    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      desiredPlaying = false;
      requestEpoch += 1;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      void releaseSentinel();
    },
  };
}
