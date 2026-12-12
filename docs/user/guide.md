# LongMorse User Guide

LongMorse is an offline-capable International Morse Code reader and audio player for long-form texts.

## Getting Content: Sources & Local Imports

Open the navigation menu (**&#9776;** button in the top bar) to access:

*   **Library:** Lists Works downloaded from online **Sources** or imported from files on your device. Choose **Open** to start reading or **Remove** to delete a Work from local storage.
*   **Sources:**
    *   **Available Sources:** Browse or search server-configured Sources and choose **Download** to store a Work offline.
    *   **Import local document:** Pick a file from your device (for example `.txt`, `.md`, or `.epub`, depending on the installed Sources). Local imports stay strictly on your device and are never uploaded when syncing.
*   **Account & Sync:** Sign in, update your password (`12` to `128` characters), or trigger **Sync now** for your remote threads and settings.

## Player Controls & Accessible Navigation

*   **Top bar:**
    *   **Location picker (`Choose reading`):** Switch Works or jump directly to any section (`frontmatter`, `bodymatter`, or `backmatter`).
    *   **`‹` / `›`:** Step to the previous or next section in the active Work.
    *   **Settings (`Settings`):** Open the 5-tab configuration drawer.
*   **Bottom transport bar:** Semantic button controls provide full non-gesture navigation alongside pointer/touch interactions:
    *   **Threads (bookmark icon, lower-left):** Manage multiple independent reading positions/speeds across Works.
    *   **Start:** Jump cleanly to the beginning of the active section, with a temporary **Undo** banner.
    *   **« Prev / Next »:** Step backward or forward by sentence. Double-tapping **« Prev** near the beginning of a sentence steps to the previous sentence.
    *   **Play / Pause:** Start or pause synchronized Morse playback and progressive text reveal.
*   **Transcript interaction:** Click any word to seek directly to that token, or drag vertically in the transcript viewport to scrub word-by-word. (Audio feedback updates without `aria-live` disruption to screen readers.)

## Reading Threads & Offline Conflicts

Each Work can have one or more **Reading Threads**, storing its own section, word position, WPM/Farnsworth settings, language, and Source preferences:

*   Click `+ New thread` in the Threads modal to branch a separate listening speed or reading pass from your current position.
*   When `7` or more threads exist, a filter box appears at the top of the Threads modal.
*   If you listen offline on a synced thread while another device moves the same thread on the server, syncing detects the divergent position and creates an **`(offline copy)`** thread without discarding either device's progress. Expand the conflict row in **Threads** and choose:
    *   **Keep offline copy** — replace the synced thread with your local position.
    *   **Use server version** — discard the offline copy and keep the server's position.
    *   **Keep both as separate thread** — promote the offline copy to its own independent thread.

## Settings Scopes (`This thread` / `Synced` / `This device`)

LongMorse organizes every option in the 5-tab Settings drawer (**CW Audio**, **Text & Reveal**, **Source**, **Appearance**, **System**) by where it applies:

*   **This thread:** WPM (`5–50`), Farnsworth effective WPM, extra word spacing (`ms`), reading language, show-word-before-playing / reveal delay & lead timing, section auto-advance, and per-thread Source options.
*   **Synced:** Morse pitch (`Hz`), tone shape (`Pure sine`, `Warm`, `Rich`), keying edge ramp (`ms`), paragraph & poetry Morse separators (`==` paragraph default, `<AA>` poetry default; supports `<...>` `2`–`8`-character prosigns keyed without inter-character spaces and `~` 7-dit pauses), CW prosign/abbreviation expansions (disabled by default per language), and global Source options.
*   **This device:** Volume, theme (`System default`, `Dark`, `Light`), transcript font & size; plus in **System**: audio backend override (**Web Audio oscillator** or **WAV HTMLAudio**, defaulted automatically on Mobile Firefox), screen Wake Lock, **Reload App**, and offline storage maintenance.

## Working Offline & Managing Local Data

*   After your first online visit, LongMorse caches the app shell, installed Source workers, and downloaded Works in your browser so you can keep listening offline—even if your login session expires while disconnected. Once back online, a non-blocking banner prompts you to sign in again when ready to sync.
*   Under **Settings -> System**, three independent cleanup actions are available:
    1.  **Clear downloaded content:** Deletes server-downloaded Works and catalogs while preserving your local imports, threads, and settings.
    2.  **Clear local imports:** Deletes locally imported files and threads attached to local imports.
    3.  **Reset all local data:** Wipes all browser IndexedDB stores and cached Source worker bundles.
*   **Export diagnostics JSON** downloads a sanitized snapshot (backend selection, plugin status, recent HTTP failure codes/request IDs; zero secrets or reading history) for troubleshooting.
