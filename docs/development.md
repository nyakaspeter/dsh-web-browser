# Development

## Structure

- `src/args.js`: the 12-parameter public schema and its mapping onto internal arguments.
- `src/format.js`: plain-text rendering of read, find and logs results.
- `src/logs.js`: bounded per-tab console and request recording.
- `src/index.js`: tool registration, web provider registration, the guidance system prompt section (each registered only when DSH provides `web` or `systemPrompt`), and output integration. The plugin never writes DSH's own settings: the user selects the provider. An earlier takeover of empty settings was removed, together with a hand-back on unload that DSH refused (a settings write from a plugin's unload runs inside DSH's reload lock and fails as a nested HMR transaction).
- `src/search.js`, `src/engine.js`, `src/markdown.js`, `src/pdf.js`: the `web_search` and `web_fetch` providers. `markdown.js` is serialized into the page like `page-dom.js` and turns the main content into Markdown there, so DSH receives finished text (`kind: 'text'`): DSH cuts an HTML body at its output limit before converting it, which would break the structure. Both tools keep a deadline under DSH's 30-second tool timeout, because a timeout or a thrown error in one query cancels the other queries of the same call. A page that reads as a feed (`role="feed"`, three or more `article` elements, or a component with `feed` in its name, taller than the screen) and comes back under 6,000 characters is scrolled to its end, up to three times within seven seconds; each scroll waits 1.5 seconds for a `fetch`/XHR request to start (taken from the request log) and three for the page to grow, and the longest reading is kept because Reddit drops entries scrolled far past. An address ending in `.json`, `.rss` or `.atom` that the site refuses (401, 403, 429) is answered in the same call with the page it belongs to (the address without the suffix and its parameters), provided that page loads; agents reach for those addresses whatever the guidance says, and sites block them. PDFs (the embedded browser has no viewer) are downloaded through the page and parsed with `unpdf`, loaded on first use; the text of the last one is kept for five minutes so `#page=N` requests do not download it again. A `.pdf` address whose navigation is aborted as a download is fetched from the site's root page instead, which is same-origin and so allowed to read it. Search engines in fallback order with their result selectors and link unwrapping; a pool of hidden pages owned by `web-engine:<n>` (no chat), reused and closed when idle. The client lets these owners open background pages only.
- `src/config.js`: the schema of the plugin's one setting, the search engine order. DSH stores it under the entry ID `web-browser`; it is volatile, so the engine reads it on every search and no restart is needed. Its page is in `client.js` (slot `plugins.bundle.config`), because DSH draws no page from a schema, and is left out on DSH builds without the `configForms` service.
- `src/client.js`: runs in DSH's renderer. Sections: compatibility and markup diagnostics, update badge, settings page, page registry and agent API, layout, tab title/toolbar.
- `src/controller.js`: chat ownership, per-chat queues, window routing, target discovery caching, guest input routing and action dispatch (read, upload, screenshot).
- `src/frames.js`: isolated worlds, cross-origin frame discovery (in-process and out-of-process via flattened auto-attach), frame offsets, frame-qualified refs, network idle and waiting for navigations started by click, press or navigate (250 ms grace to start, then until the top document stops loading).
- `src/cdp.js`, `src/endpoint.js`: loopback transport with child sessions and event subscriptions; `DevToolsActivePort` discovery and verification.
- `src/page-dom.js`, `src/interactions.js`, `src/read.js`: in-page DOM snapshots and actions, input dispatch (keys, clicks, drag, text insertion), cross-frame read pagination.
- `src/transfer.js`: page-side streamed downloads (hidden `.part` files renamed when complete, stale ones swept), download naming (into the chat working directory, else the plugin folder), upload path confinement.
- `src/screenshot.js`, `src/image-output.js`: bounded capture and DSH image attachments.
- `src/autostart.js`, `src/desktop.js`, `src/restart.js`, `scripts/auto-restart.mjs`: normal-launch debugging setup; `restart.js` holds the testable restart flow.
- `src/compatibility.js`, `src/help.js`: build checks and sectioned agent guidance.

The DSH client runs directly from one file. For the host, npm runs [build-consent.mjs](../scripts/build-consent.mjs) during `npm ci` and `npm pack`. The first build needs GitHub access to generate `src/consent-engine.js` from the pinned Consent-O-Matic revision. Later builds reuse it if its SHA-256 matches. Review upstream changes and the license before updating the revision and expected hash. The archive includes the generated engine and license. Runtime updates read only JSON rules.

The client `BUILD` literal has to match `package.json`; `npm version` updates both and the compatibility test checks it.

## Context budget

The tool definition is sent with every model request, so it is kept to about 480 tokens: 12 parameters, with per-action variants in `mode` and string inputs in `text` (see `src/args.js`). Details live in `help`. The guidance prompt section (about 1,200 characters) is also sent every time; it says when to look things up and when to show a page, not how. It has two variants, depending on whether this plugin backs `web_search` and `web_fetch`. Large results (read, find, logs) are plain text rather than JSON. A test fails if the definition or help grows past its budget; raise those limits only deliberately.

## Integration constraints

A plugin-owned webview keeps a stable DOM parent. Revealing it positions its existing container over the sidebar viewport; moving the guest between parents can destroy it. Layout and toolbar updates are event-driven.

Native tabs remain owned by DSH. Do not release their leases on plugin unload. Native opening expands the sidebar and may not initialize a guest in an off-screen chat, so background creation uses plugin-owned pages.

The **Browser tabs** section is registered with DSH's `sessionPanelActivities` service (its README and source ship in `dsh-client-ui-session-panel` inside `app.asar`); DSH draws the section and its rows, the plugin supplies the items, the globe and the ✕. Whatever the items are read from must not throw, because DSH's own panel would break with it. Rows report `waiting`: DSH animates `running`, and hides `inactive` rows entirely once the panel lists more than ten items. DSH's own tabs have no webview after a restart, so their names come from its saved `dsh.sidebar-browser.v1` state. Page icons are loaded by the page itself, from its own site only, and handed over as a small PNG: DSH's window must never request an address a page chose. Those requests carry a URL fragment so that `logs` leaves them out. Background rows are drawn fainter through a mark on the ✕ and DSH's `data-activity-*` attributes.

DSH keeps the browser tabs of archived chats running, its own included, although it cannot open those chats. The window part therefore watches the `workspaces` service's `archivedSessionIds` and the `api-session/removed` event, which plugins that delete chats send too. That event alone proves nothing, because DSH also sends it when it only unloads a chat, so the fresh list from `remote.session.list` decides. Which of DSH's own tabs an agent opened is only remembered until the window reloads.

`sidebar.actionsFor(session)` is undefined until DSH's window has opened that chat (checked on 0.3.0-rc.5), as with a chat used only from a phone's browser. Only showing a page needs it: background pages must keep working without it, and `open` with `background:false` and `focus` then return `visible:false` with a message instead of failing.

DSH does not record which device a message came from: every signed-in device is the same owner, and `source.principal` is only set for others. `src/device.js` therefore reads the `Host` header in DSH's `connection/request` event, which the app's own window always sends as `127.0.0.1`, and ties it to the message that request puts in the chat's inbox. It counts from `agent/inbox/claimed`, because a message can wait in the queue. Agents and the jobs they start keep running in the async context of the request that woke them, so messages without an `rpcId` are ignored. Nothing is stored: after a restart a chat counts as local until the next message. `open` with `background:false` and `focus` then return the address and a message (`LINK` and `TAB_LINK` in `src/controller.js`) with example replies. There is no way to show a page on the computer from another device: agents given one also used it when the user only asked again.

Page setup (`PageContext.init`) and opening a tab do not run under the calling action's abort signal. Setup is shared by every later action on the tab, so a cancel must not leave it half done; an open that stopped half way would leave a tab nobody was told about, so it finishes and the tab is closed again if the caller has gone. In-page scrolling always passes `behavior: 'instant'`: pages with `scroll-behavior: smooth` would otherwise report positions from before the scroll.

Route keyboard input, text insertion (`webview.insertText`) and reload/back/forward through the guest webview methods. Direct CDP key dispatch and history/reload commands affected the main DSH window during integration testing. Do not use native `capturePage`: it caused an Electron crash. Keep screenshot failures bounded and require explicit user-requested retries.

Plugin DOM code runs in a CDP isolated world (`Page.createIsolatedWorld`), never in the page's main world; only the user-facing `evaluate` action and the one-time random marker that identifies a guest's debugging target use the main world. Out-of-process frames only receive mouse input sent to their own session, in coordinates relative to that session's root frame. Chromium produces no frames for `opacity: 0` layers, so screenshots of parked pages briefly raise the container to `0.01` opacity.

Network-idle tracking counts the main document and main-frame-session requests only: an out-of-process iframe's document request starts in the parent session but finishes in the iframe's own session, sometimes before tracking reaches it. Child sessions are registered on the CDP connection itself so modules that start late still adopt them.

Plugin tabs acquire storage with a per-chat key (`dsh-web-browser:<session>`); search and fetch pages share `dsh-web-browser:web-engine:`, never DSH's workspace keys, so they never see the user's sign-ins.

Guest pages present as plain Chrome except on YouTube, where playback requires native browser APIs and user agent. DSH's webview user agent carries the app name and an `Electron/<version>` token, its client hints list no Google Chrome brand, and Chromium reports `navigator.webdriver` while remote debugging is on — sites block that browser shape. The controller reads the host's UA and Chromium version from `/json/version` (cached per endpoint) and every `PageContext` applies, before the first load, an `Emulation.setUserAgentOverride` (UA only: Electron's protocol rejects the `userAgentMetadata` parameter) plus a document-start script that deletes `Navigator.prototype.webdriver` and rebuilds `navigator.userAgentData` with Google Chrome brands derived from the overridden UA. Out-of-process iframe sessions get both on adoption. `Sec-CH-UA` request headers cannot be rewritten through CDP emulation on Electron, so sites that check those headers strictly may still tell.

The integration uses some undocumented session-specific sidebar APIs and webview attributes. `engines.dsh` is an open range (`>=0.2.0-rc.2`), so DSH does not block the plugin on updates; DSH ignores the `@deepseek-ai/dsh-*` peers when `engines.dsh` is present. Never pin those peers to an exact version. The client reports missing APIs as `DSH_INCOMPATIBLE` instead of failing silently, so after a DSH release run `npm run doctor` and the live tests, then update the tested version in the README. Avoid dumping application logs: they can contain credentials.

## After a DSH release

1. `npm run check:dsh` reads the installed `app.asar` and verifies every API, markup string and storage-key format the plugin depends on.
2. `npm run doctor` with the plugin enabled checks the running app, including client diagnostics warnings.
3. `npm run test:live` in a disposable chat.
4. Update the tested version in the README.

## Releasing

Every push to `main` becomes a release: `.github/workflows/release.yml` runs the tests on Windows, tags the version `vX.Y.Z`, and attaches the packed `.tgz` to a GitHub release that lists the commit titles since the previous one. Nobody pushes tags by hand. Installed plugins learn about a release through the daily update check.

The version is never set by hand. Run `npm run bump` after committing and before pushing: it calculates the version from the [conventional commit](https://www.conventionalcommits.org) titles since the last release, taking the largest step any of them asks for:

| Commit title                                            | Step                         | Example                        |
| ------------------------------------------------------- | ---------------------------- | ------------------------------ |
| `feat: …`                                               | minor                        | 0.16.2 → 0.17.0                |
| `fix: …`, `docs: …`, `chore: …` and anything else       | patch                        | 0.16.2 → 0.16.3                |
| `feat!: …`, or a `BREAKING CHANGE:` line in the message | major, or minor before 1.0.0 | 1.4.0 → 2.0.0, 0.16.2 → 0.17.0 |

It puts the number (`package.json`, the lockfile and the client `BUILD` literal) into the last commit, so `main`, from which DSH installs the plugin, always carries it. When a push arrives without a new number, the workflow adds one in a `chore(release): X.Y.Z` commit on `main`; run `git pull --rebase` after that. Only the step to 1.0.0 is made by hand, with `npm version major --no-git-tag-version` in the pushed commit instead of `npm run bump`.

Several commits in one push share one release. Wait for a release to finish before the next `npm run bump`, which counts from the newest tag. A push whose tests fail gets none; its changes go out with the next one. Re-running a failed run is safe. The steps are in `scripts/release.sh`.

## Live tests

Enable the plugin, run `npm run doctor`, and select a disposable test chat. These checks open local fixture pages and do not require model calls. Some reveal tabs or interact with the sidebar; run them while DSH is idle.

```sh
npm run test:live
```

`npm run test:web` checks `web_search` and `web_fetch` the same way: the plugin's own engine in DSH's hidden tabs, with no chat and no model call. Local fixtures cover Markdown, section addresses, three fetches at once, a feed that loads more when scrolled, long PDFs read on by page, a PDF sent as a download, and failures; the second half fetches a real article and runs real searches, so it needs a network connection, reports which search engines blocked the browser, and fails when a result carries an engine's redirect instead of the real address. Every line carries the time the check took.

```sh
npm run test:web
```

This runs interaction, compact-read and feature checks. The feature check goes through the tool interface and covers isolated worlds against a page that monkeypatches DOM APIs, main-content reads, find, in-process and out-of-process cross-origin frames, logs from the first load, HTML5 drag-and-drop, upload, download, screenshot modes and network idle.

Fixture scripts clean up their own tabs.

Check manually that the **Browser tabs** section lists, shows and closes background and native tabs, that archiving a chat closes its agent's tabs and an undo within 10 seconds keeps them, that background opens leave the sidebar unchanged, reveal preserves form/page state, native tabs retain their toolbar, and minimized screenshot failures do not trigger retries. Verify an actual agent turn after changes to tool guidance or attachment output.

## Packaging

`npm pack --dry-run` should include source, the icon, `locale/en.json` (the name DSH shows for the plugin), the automatic-restart helper, README, license, package metadata, and the Cordis patch. Tests, development fixtures, CI, and development docs remain in GitHub but are excluded from the installed archive.

After installing a new archive, fully quit/reopen DSH to reload host and client code. Test output from a previous installed version does not validate changed source.

## Local installation and diagnostics

Requires Node.js 22 or newer. Run `npm ci`, `npm test`, and `npm pack`, then install the generated `.tgz` through DSH’s Add plugin dialog. Fully quit/reopen after upgrading. Run `npm run doctor` to check the connection and host/client build match.

Startup discovers the parent DSH process and bundled Node runtime. The helper obtains a random port from the OS on IPv4 loopback and passes it explicitly to DSH. Chromium’s port-zero launch mode caused YouTube seeks beyond the buffer to stall. Before publishing `DevToolsActivePort` in the plugin state directory, the helper verifies the flagged desktop process, listener ownership and stable browser socket path. Discovery checks the socket path and still accepts Chromium’s own file from an older launch. macOS uses the detected app bundle; Windows uses the detected executable; Linux preserves the original AppImage path when available. There are no custom launcher or environment settings. Only startup requests automatic Quit. An atomic claim prevents overlapping waits and a launch marker prevents restart loops. If DSH is already running again when the original process exits (the user reopened it), the helper does not launch another instance; that launch's own plugin handles its restart. Success is only recorded when a DSH process started with the restart flag is running and its endpoint still verifies after a settle period, because a second launch that hands off to an existing instance can publish a port briefly before exiting. It never force-quits DSH. If the macOS AppleScript Quit request fails or times out, the helper waits for manual Quit. Linux checks the SIGTERM handler bit in `/proc/<pid>/status` and rechecks the launch identity before sending one SIGTERM. Electron routes this to Browser::Quit. If the handler cannot be verified or permission is denied, the helper waits for manual Quit. Windows uses UI Automation in `src/windows-quit.ps1` to invoke Application → Exit in the claimed process, preserving task confirmation. On all platforms, only browser tool responses show manual Quit instructions while the helper waits. The helper does not send desktop notifications. The desktop check excludes local subprocess runners that use the same executable and may outlive the main process. After a one-minute exit timeout the helper releases its claim. A subsequent browser call without a debugging endpoint starts a fresh one-minute wait for manual Quit. Background tab cleanup cannot start a helper. Failure diagnostics live in the platform state directory: macOS Application Support, Windows LocalAppData, or Linux XDG state home, under `dsh-web-browser`. Unit tests run on Windows before every release and on macOS during development; the Windows menu exit and debug relaunch have also been verified against a live desktop.
