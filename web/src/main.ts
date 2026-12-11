import { LongMorseApp } from "./ui/app.js";

async function registerServiceWorker(app: LongMorseApp): Promise<void> {
  if (
    typeof navigator === "undefined" ||
    !("serviceWorker" in navigator) ||
    !navigator.serviceWorker
  ) {
    app.setServiceWorkerStatus("Unavailable");
    return;
  }

  try {
    const reg = await navigator.serviceWorker.register("./sw.js", {
      scope: "./",
    });
    if (reg.active) {
      app.setServiceWorkerStatus("Active");
    } else if (reg.installing) {
      app.setServiceWorkerStatus("Installing");
    } else {
      app.setServiceWorkerStatus("Registered");
    }
  } catch {
    app.setServiceWorkerStatus("Registration failed");
  }
}

async function boot(): Promise<void> {
  const app = new LongMorseApp(document);
  await app.init();
  void registerServiceWorker(app);
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      void boot();
    });
  } else {
    void boot();
  }
}
