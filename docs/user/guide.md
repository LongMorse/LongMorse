# LongMorse User Guide

LongMorse is an offline-capable, web-based International Morse Code reader and audio player for long-form texts,
designed for mobile devices and desktop use. You can install it as an application on the home
screen of your mobile device, or use it from within a browser. You can load your own files into it,
and browse books and other content to play.

It is meant both for learning and for enjoying Morse Code. It has features both for experienced
telegraphers (such as substituting common Morse Code abbreviations and using prosigns) and those
just learning (such as "Farnsworth" spacing and extra spacing between words).

It is Open Source. You can use it freely hosted at [longmorse.net](https://longmorse.net/), and
you can run it on your own systems if you prefer.

It is intended to be accessible, usable if zoomed in a web browser, and the interface is intended
to be usable using screen reader assistive technology. However, it does not speak the words as
they are played in Morse.

LongMorse can be used anonymously, without creating an account. It also has optional accounts that
give you the ability to sync your listening state across devices, and may allow you to access
additional plugins depending on whether the server you are using provides them.

After your first online visit, LongMorse keeps a copy of all the parts of your application in the browser.
It also holds downloaded Works in your browser so you can keep listening offline—even if your login
session expires while disconnected. Once back online, a non-blocking banner prompts you to sign in again when ready to sync.

## Getting Content

To use LongMorse, you need something to listen to. The things you listen to are called **Works.**
You access them via **Sources** and store them in your **Library.** Some Works may be online-only
with limited ability to store on your device, limiting offline use. Other Works may be stored
on your local device.

Open the navigation menu (**&#9776;** button in the top bar) to access:

*   **Library:** Lists Works added from online **Sources** or imported from files on your device. Choose **Open** to start reading or **Remove** to delete a Work from local storage. In your Library, Works that require at least some online access to play show a cloud icon; Works that work fully offline show a checkmark icon.
*   **Sources:**
    *   **Available Sources:** Browse, filter, or search server-configured Sources, expand duplicate-edition groups to compare editions, and choose **Add** to add a Work to your Library (or **Open** if already added).
    *   **Import local document:** Pick a file from your device (for example `.txt`, `.md`, or `.epub`, depending on the installed Sources). Local imports stay strictly on your device and are never uploaded when syncing.
*   **Account & Sync:** Sign in, update your password (`12` to `128` characters), or trigger **Sync now** for your remote threads and settings.
*   **Help & About:** View app and Source help information.
*   **Admin:** Button at the bottom of the navigation menus is visible only to administrator accounts.

## Player Controls

*   **Top bar:**
    *   **Menu:** (**&#9776;**)
    *   **Location picker (`Choose reading`):** Switch Works or jump directly to any section. Some works have only one section, some have multiple sections, and some have two levels of sections. The location picker changes shape depending on the work you are listening to, and may use two lines on narrow devices like phones.
    *   **`‹` / `›`:** Step to the previous or next section in the active Work.
    *   **Settings (`Settings`):** Open the 5-tab configuration drawer.
*   **Bottom transport bar:** Semantic button controls provide full non-gesture navigation alongside pointer/touch interactions:
    *   **Threads (bookmark icon, lower-left):** Manage multiple independent reading positions/speeds across Works. These are bookmarks that move as you listen. Each work you are listening to has at least one thread, but you can create more.
    *   **Start:** Jump directly to the beginning of the active section, with a temporary **Undo** banner.
    *   **« Prev / Next »:** Step backward or forward sentence by sentence. Double-tapping **« Prev** near the beginning of a sentence steps to the previous sentence. At the start or end of a unit (for example, a book chapter), these can move to the previous or next unit. When navigating while playing, LongMorse inserts a word-separator pause before resuming.
    *   **Play / Pause:** Start or pause synchronized Morse playback and progressive text reveal.
*   **Transcript interaction:** Click any word to move directly to that word, hiding all words past it. Drag vertically in the transcript viewport to "scrub" forward and backward word-by-word.
*   **Keyboard shortcuts:** When no menu or dialog is open, use `Space` to play/pause, `←` / `→` to step word-by-word, `↑` / `↓` to step sentence-by-sentence, `Home` / `End` to jump to the start/end of the current section (or step to the adjacent section at boundaries), and `Esc` to close open drawers or dialogs.

## Reading Threads

Each Work has one or more **Reading Threads**, storing its own section, word position, WPM/Farnsworth settings, language, and Source preferences.

*   Click `+ New thread` in the Threads modal to start a new, separate thread from your current position.
    *   Give it a memorable name.
    *   It will store your navigation location, as well as other settings like speed and UI language.
*   When `7` or more threads exist, a filter box appears at the top of the Threads modal.
*   If you listen offline on a synced thread while another device moves the same thread on the server, syncing detects the divergent position and creates an **`(offline copy)`** thread without discarding either device's progress. Expand the conflict row in **Threads** and choose:
    *   **Keep offline copy** — replace the synced thread on the server with your local position and settings.
    *   **Use server version** — discard the offline copy and keep the server's position.
    *   **Keep both as separate thread** — promote the offline copy to its own independent thread, in which case you should rename it.

## Settings

The Settings menu contains not only application settings, but also application data management.

Most numeric settings in LongMorse can be set either by moving a slider or typing in a desired number.

LongMorse organizes every option in the 5-tab Settings drawer (**CW Audio**, **Text & Reading**, **Source**, **Appearance**, **System**)
by where it applies:

*   **This thread:** each individual thread has its own, which are synced to the server as part of the thread if you have an account.
*   **Synced:** These settings are synced to the server if you have an account, but are not part of a thread.
*   **This device:** These settings are individual to the device, and are not synced even if you have multiple devices signed into an account.

At the bottom of the Settings drawer is a **Restore defaults** button that restores device settings, synced settings, and the active thread's preferences to defaults (leaving your Library content and other threads intact).

In the **CW Audio** tab:
*   **This thread:**
    *   **Speed** sets the dit rate in words per minute of the standard "PARIS" form.
    *   **Add training space** allows you to add additional space between characters and words.
    *   **Effective WPM** (active only if Add training space is enabled) adds additional space between characters and words, commonly called "Farnsworth" spacing, such that the PARIS word now is heard at the specified slower rate. This is commonly used in training in order to hear the individual characters as a unit by sending at 20–40 WPM, but leaving additional time for recollection between characters. New operators often start with this at 5–8 WPM.
    *   **Additional word space** (active only if Add training space is enabled), specified in `ms`, adds even more space between words than the space added by Effective WPM.
*   **Synced:**
    *   **Pitch:** The base tone in Hz.
    *   **Tone Shape:** Although most Morse Code is sent as a pure sine wave, there are situations where this is not the best listening experience. For example, in a vehicle or small room with more than one speaker, the acoustics may create nodes and waves that change the perceived volume substantially as you move your head. Therefore, you can choose whatever tone works best for you.
        *   **Pure Sine:** (default) This is the typical Morse tone as produced by a radio using a real or synthesized Beat Frequency Oscillator (BFO).
        *   **Warm:** This is a harmonically moderately complex tone.
        *   **Rich:** This is the harmonically richest tone provided.
    *   **Tone rise/fall duration:** Keying edge ramp; default 5 ms. Instantly starting or stopping the tone creates "key click". This control allows you to trade off between perceived "key click" and "soft code". The maximum tone rise/fall duration possible depends on the character speed.
*   **This device:**
    *   **Volume:** % of maximum possible volume available on the device.

In the **Text & Reading** tab:
*   **This thread:**
    *   **Word Expose Delay:** How long after finishing sending a word before exposing it on the screen. (You might delay this more to compensate for Bluetooth lag, or in combination with Additional word space to give additional time for recollection before seeing the word exposed.)
    *   **Show word first:** You may choose to expose each word before playing it to "follow along", in which case you may also set **Lead** time for how long before playing the word to expose the word visually.
    *   **Auto-Advance:** Toggle automatic playback across sequential units (e.g. chapters) within the same group, with **Max** units setting the maximum total units per **Play** press (`0` = no limit).
*   **Synced:**
    *   **Paragraph Separator** (default `==`) and **Poetry Line Separator:** (default `<AA>`); supports `<...>` `2`–`8`-character prosigns keyed without inter-character spaces; and `~` to visually indicate a space-length 7-dit pause.
    *   **CW Abbreviations:** Word replacements, specific to each supported language. Can be entirely enabled and disabled, and each individual replacement can be individually controlled. You can choose to practice hearing "FER" instead of "FOR", "B4" for "BEFORE", etc.
    *   **Show abbreviated text:** If not set, then the original text is shown while the abbreviated text is sent; for example, "before" is shown but "B4" is sent. If set, then the abbreviations are shown in the text.

In the **Source** tab, you may find an **Edition** switcher when a Work offers multiple aligned editions, along with settings specific to the source that provides the current work. Each work is provided by a plugin, so the options here may be different for different sources, and are not documented here.

In the **Appearance** tab:
*   **This thread:**
    *   **Language:** The UI (not content) language.
*   **This device:**
    *   **Theme:** **System,** (default), **Dark,** or **Light.** On mobile devices with OLED screens (most modern mobile devices), dark will use slightly less power. On devices with LED/LCD screens, light will use less power.
    *   **Font Family:** **Monospace,** **Sans-serif,** (default), or **Serif** font for the transcript only, not the UI elements.
    *   **Font Size:** Set in nominal pixels following web standards (not necessarily device physical pixels) of the font for the transcript only, not the UI elements.

In the **System** tab:
*   **This device:**
    *   **Audio Engine:** On most browsers, this defaults to **Web Audio API** which uses less memory, CPU, and battery. On Firefox Mobile only, this defaults to **Buffered Audio**, due to audio glitches with the Web Audio API on that browser family during testing.
    *   **Keep screen awake while playing:** On by default; on mobile devices, if the screen is not kept awake, the audio may not continue playing.
    *   **Reload App** reloads the application. This is like the refresh button in a browser, which is not available when you install LongMorse as a Progressive Web App (PWA) on the home screen of your mobile device.
    *   **Clear Remote Content** removes all **downloaded** content from this specific device. It does not remove content from the server itself; the server does not hold per-user playable content for you to remove. This frees up storage on your device. It is equivalent to using the **Remove** button on every non-local work in your **Library.**
    *   **Clear Local Imports** removes all the **local imported works** from the internal LongMorse application storage on this device. It does not remove the files that you imported from their original location on your device, only the internal data. It is equivalent to using the **Remove** button on every local work in your **Library.**
    *   **Reset All Local Data:** removes all the application storage and is equivalent to starting over on a new device. It does not remove your synced settings or threads from the server.
    *   **Export Diagnostics:** Provides a file to use for filing bug reports. It is intended not to include private information, but still review it before attaching it to a bug report.

## Bug reporting

LongMorse has no warranty, but we would like to fix bugs anyway.

[View existing issues](https://github.com/LongMorse/LongMorse/issues) or
[report LongMorse issues](https://github.com/LongMorse/LongMorse/issues/new/choose), at GitHub, which requires
a free GitHub account. If you see errors, you may attach or paste the output from **Export Diagnostics** to your issue.

LongMorse is intended to support screen reader use for users with limited or no vision. However, it does not
read the text of the document over the CW audio. Feedback from users with limited or no vision is requested.
You may file issues describing accessibility problems just like any other issue in the software

You may [self-host LongMorse](https://github.com/LongMorse/LongMorse/blob/main/docs/self-hosting/deployment.md)
and contribute changes, including new features, bug fixes, and even new plugins that provide access to additional
sources. In doing so, please respect the terms of the
[CONTRIBUTING.md](https://github.com/LongMorse/LongMorse/blob/main/CONTRIBUTING.md) file.

## License

LongMorse is Open Source software, available to use under the terms of the MIT license.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
