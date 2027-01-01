# DSH Web Browser

Free web search and page fetching for DeepSeek Harness, with no API keys: DSH's own `web_search` and `web_fetch` tools run in a real browser, so pages that need JavaScript or block plain downloads (Reddit, for one) just work. Agents also get a `browser` tool to click, type, fill forms, take screenshots and show pages in the sidebar, including tabs you opened yourself.

**Experimental · DSH Desktop 0.2.0-rc.2 or newer (tested through 0.3.0-rc.1)**

Formerly **dsh-sidebar-browser-control**. To switch, uninstall the old plugin first: both add the same browser tool. Downloads move to the new folder automatically.

Startup supports macOS, Windows, and Linux. Desktop integration has been tested on macOS; Windows automatic restart has also been tested. Linux still needs real-app validation.

## Install

In **Plugins → Add plugin**, paste the GitHub repository URL:

```text
https://github.com/nyakaspeter/dsh-web-browser
```

Enable the plugin, then fully quit and reopen DSH. Launch DSH normally—no terminal setup, path settings, or build step is needed. The plugin detects the running installation and its bundled runtime. It may relaunch DSH once to enable local debugging; it does not modify the app bundle.

If automatic Quit fails, a browser tool call during setup returns instructions for your platform. The plugin shows no desktop notification. DSH may still ask for confirmation if tasks are running.

- **macOS** — Press **⌘Q** in DSH.
- **Windows** — Right-click the DSH tray icon and choose **Quit DeepSeek Harness**. Closing the window only hides it.
- **Linux** — Press **Ctrl+Q** in DSH.

At startup, the helper waits one minute after requesting Quit. If that times out, the next browser call starts a fresh one-minute wait and tells you how to quit manually. It leaves DSH open until you quit. Calls during an active wait do not extend it. After DSH reopens automatically, repeat your original request.

DSH has no plugin auto-update. When a newer GitHub release exists, the plugin's page in **Plugins** shows an **Update available** tag next to the version (checked at most once a day; click it to open the release). To update, add the repository URL again in **Plugins → Add plugin**, then fully quit and reopen DSH.

### DSH updates

The plugin declares `engines.dsh >=0.2.0-rc.2`, so DSH updates no longer block it. It depends on some undocumented DSH internals; if a release changes them, `status` reports `DSH_INCOMPATIBLE` or a diagnostics warning instead of failing silently.

## Search and fetch

On DSH builds with a web provider setting (0.2.2 and newer), the plugin registers itself as the **Web browser (dsh-web-browser)** provider for both search and fetch. Select it yourself on the **Plugins** page, under **Web search and fetch**, once for search and once for fetch: the plugin never changes these settings. Until a provider is selected, DSH chooses on its own: search on a DeepSeek model uses DeepSeek's search, and fetch can fail with `multiple usable web providers are registered` because DSH will not pick between its own fetch provider and this one. If you disable or remove the plugin while it is selected, DSH answers every search and fetch with `configured web provider "web-browser" is not registered` until you select another provider there.

- `web_search` loads one search engine's result page and returns its results: Startpage first (Google's results), then Bing, DuckDuckGo, Brave and Google when an engine fails or finds nothing. When an engine finds fewer than 5 results, the others among the first three in the order add theirs below, without duplicates. To change that order, open this plugin on the **Plugins** page, move the engines under **Search engines** and save; it applies from the next search. An engine that shows a CAPTCHA or consent page is skipped for 15 minutes, and one that twice finds nothing where the next engine does, for 5; skipped engines are still asked when the others have nothing. A query that finds nothing returns that as its answer, so the other queries of the same call still come back. Startpage, Bing and DuckDuckGo results carry the page's real address. Brave and Google only give redirect links of their own, which is why they are last by default: the plugin opens a search's links one by one, 2 seconds apart, to see where they lead, without loading the page itself. A search answered by one of them therefore takes longer, up to about 24 seconds, and links it had no time for stay redirects. If the engine shows a bot check instead, the plugin leaves its links alone for 15 minutes. `web_fetch` follows a link that is still a redirect to the real page, and reports its final URL.
- `web_fetch` renders the page and returns its main content as Markdown (headings, lists, tables, code and links, without navigation, page headers and footers, or pinned banners), with its final URL, HTTP status, and publication date and author when the page states them. A page longer than 50,000 characters first drops link addresses inside paragraphs, then stops and lists the addresses of the sections that are left: fetching `page#section` starts reading at that section. Bot checks that pass by themselves (Cloudflare, Anubis) are waited out for up to 8 seconds; one that needs a person is returned with a note to show the page to the user. An address that is a file download fails at once and points to the `browser` tool's download action. Both tools work to a deadline of about 25 seconds, under DSH's own 30-second limit, and return what they have by then (PDF downloads excepted). When a site refuses a `.json`, `.rss` or `.atom` address (HTTP 401, 403 or 429), the page it belongs to is read in the same call, with a note saying so. A feed that first shows only a few entries and loads more when scrolled (Reddit, for example) is scrolled to its end up to three times, and the result says that more can be had with the browser tool. PDFs are downloaded through the page and returned as text, page by page: about 40,000 characters at a time, ending with the address of the next page (`file.pdf#page=22`) to read on, which is answered from memory without downloading the file again. A PDF that the site sends as a download instead of showing it is read the same way, through a page of that site. A PDF with no text layer (scanned pages) is kept in the plugin's `downloads/web-fetch` folder, and its path is returned so OCR or image tools can read it: DSH's embedded browser has no PDF viewer to screenshot.
- Search and fetch run in up to three hidden tabs that belong to no chat. They share one cookie store of their own, separate from your chats and DSH's tabs, cleared when DSH quits. Idle tabs close after a minute, and popups from these pages are ignored.
- Except on YouTube, pages see a plain Chrome, not an automated Electron browser: guests get a clean user agent and client hints matching the real Chromium engine, and `navigator.webdriver` is hidden, so sites do not block DSH's browser shape.
- YouTube keeps the browser’s native user agent and client hints for video playback. Fully quit and reopen DSH after updating so the new debugging launch settings take effect.
- DSH's window must be open: the pages run in it.

## Web browsing

Under **Plugins → Web browser → Web browsing**, both settings default to on and can be changed independently.

**Automatically reject optional cookies** runs the [Consent-O-Matic engine](src/consent-engine.js) with all optional categories disabled. It uses the full [official rule list](https://github.com/cavi-au/Consent-O-Matic/blob/master/rules-list.json). Sites without a matching rule may still ask for a decision, including YouTube. There are no custom consent handlers. Turning the setting off stops automation and leaves saved site preferences in place.

While enabled, the plugin checks for new rules every 24 hours. It reads only JSON from the official repository snapshot and caches the complete set under `filters/consent-o-matic.json`. If an update fails it retains the last successful set and retries after 15 minutes. On first use, automation waits for a successful download. The engine itself ships with the plugin.

**Block ads in built-in browser** filters ads and trackers. It covers DSH sidebar tabs, plugin tabs, and hidden search and fetch pages. Save changes to update open tabs. Reload an existing page if it loaded before filtering started or if you want to retry blocked requests.

Ghostery matches requests locally and hides ads with CSS. The plugin downloads EasyList, EasyPrivacy, Peter Lowe’s list, URLhaus, uBlock’s core lists and regional lists matching the browser’s preferred languages (for example, HUFILTER for Hungarian). It also uses HaGeZi Pro for third-party trackers. It caches the [subscriptions](src/filter-lists.js) under `filters` in the plugin state folder and checks for updates daily while in use. Failed downloads fall back to cached lists. With no available lists, browsing continues unfiltered.

On YouTube a bundled script removes ad placements from player data, leaving the video streams untouched. The plugin never runs scripts from downloaded lists. Ads embedded in the video itself and some consent walls may still appear.

## Use

Ask naturally:

> Open example.org in the background and summarize it.
>
> Show me that tab.
>
> Fill in the form in my existing browser tab.

Agents discover the `browser` tool automatically, and a short system prompt section tells them when to look things up instead of answering from memory, how to search (a few short queries per call) and read (open the best results, not just snippets; read pages with `web_fetch` rather than shell commands), and when to show a page: when seeing it helps or the user has to act there. It supports reading pages (including cross-origin frames), clicking, typing, keypresses, scrolling, dragging, uploads, downloads, screenshots, and page debugging. Detailed instructions are available to the agent through `help`.

- Requests like “open Google News” or “show me that page” reveal the sidebar, including when you imply wanting to see it. Questions like “what’s the latest news on Google News?” use background browsing and get an answer in chat. Explicit background requests stay hidden. Revealing an existing page preserves its running state.
- When you ask from another device, such as a phone’s browser, you get the page’s link in chat instead, because you would not see a page opened on the computer. The link opens in that device’s own browser, without the logins or filled-in forms of the agent’s tab. Your latest message decides, so you can switch devices within a chat. The device counts as another one when it opened DSH at an address other than `localhost`.
- Agents keep working when you switch chats. Each agent can access only its own chat’s tabs. In a chat the DSH app has not opened since it started, for example one used only from another device, pages run in the background; open the chat in the app to see them.
- DSH’s session panel (the list button at the top right of a chat) has a **Browser tabs** section with the chat’s background and sidebar tabs. Background tabs are fainter. Click a tab to show it in the sidebar as it is, or point at it and click ✕ to close it. Agents are told to close tabs they no longer need, but nothing closes them automatically before you archive or delete the chat, so this is where to find leftovers. It needs a DSH version with that panel (tested on 0.3.0-rc.5), and is not shown when you use DSH from another device.
- Ten seconds after you archive a chat, the tabs its agent opened are closed; a quick undo keeps them. Tabs you opened yourself stay for when you restore the chat. If another plugin lets you delete chats, deleting one closes all its browser tabs.
- Existing native tabs keep DSH’s toolbar. Background tabs use a matching plugin toolbar, including when revealed.
- Agent tabs use cookie storage private to their chat: tabs in one chat share it, but it is separate from other chats and from DSH’s own browser tabs, and it is cleared when DSH quits. Tabs you open yourself in DSH keep DSH’s storage.
- Uploads only accept files inside the chat’s working directory or its browser downloads folder. Downloads (any size, streamed to disk; failed or interrupted ones leave no partial file, and existing files are never overwritten) are saved in the chat’s working directory. Chats without one, and scanned PDFs from `web_fetch`, use a per-chat folder in the plugin’s state directory: `~/Library/Application Support/dsh-web-browser/downloads/` on macOS, `%LOCALAPPDATA%\dsh-web-browser\downloads\` on Windows, `~/.local/state/dsh-web-browser/downloads/` on Linux. DSH blocks the browser’s own downloads, so the plugin fetches files through the page with its cookies.
- Reads are plain text: the page's main content (when the page marks it) plus one line per control, paginated. `find` returns just the matching elements. The tool definition is about 480 tokens.
- Console output and network requests are recorded per tab from the moment it opens; `logs` shows what is new since the last call.

## Tool actions

One tool, `browser`, provides these actions. Page actions generally require a `tabId` from `open` or `list`; `help` describes the full parameters.

| Actions                          | Purpose                                                                                                                         |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `help`, `status`, `list`         | Instructions, readiness, and this chat’s tabs                                                                                   |
| `open`, `focus`, `hide`, `close` | Open pages and manage visibility or lifetime                                                                                    |
| `navigate`                       | Go to a URL, back, forward, or reload                                                                                           |
| `read`, `find`                   | Read text and controls, or find specific elements                                                                               |
| `click`, `hover`, `drag`         | Interact by ref, selector or coordinates; clicks wait for navigations they start and report tabs they open; drag supports HTML5 |
| `type`, `press`                  | Fill or type into fields (incl. rich editors), select, check, send keys and combos                                              |
| `scroll`, `wait`                 | Scroll by steps, to the top or bottom, or to an element; wait for a condition, including network idle                           |
| `dialog`                         | Inspect, accept, or dismiss JavaScript dialogs                                                                                  |
| `upload`, `download`             | Set files on file inputs; save links or URLs with page cookies                                                                  |
| `screenshot`                     | Capture the viewport, full page, or one element                                                                                 |
| `evaluate`, `logs`               | Run JavaScript; read console output and requests                                                                                |

Parameters: `action`, `tabId`, `url`, `target` (ref, CSS selector or `x,y`), `text`, `mode`, `offset`, `full`, `background`, `files`, `timeoutMs`, `retry`.

## Security

The plugin’s DOM code runs in a separate JavaScript world, so pages can’t see or tamper with it. There is no raw DevTools access; navigation only accepts HTTP(S). Downloads are fetched by the page itself, so they get exactly the access the page has. `logs` never records request headers (cookies, auth), but bodies can contain private data.

Local debugging listens on a random loopback port. The restart helper checks that DSH owns the listening port and saves the browser socket path in the plugin state folder. The plugin checks this path again when discovering the endpoint. Any local process can still reach the debugging endpoint while DSH runs, and that endpoint gives broad control of the app. Website content is untrusted, and logs may contain sensitive page data. To remove the integration and debugging flags, disable or uninstall the plugin, then quit and reopen DSH normally.

## Limitations

Screenshots of background plugin tabs work while DSH is behind other windows. They are impossible while DSH is minimized (Chromium draws nothing; tested, including capturing the main window) and for native DSH tabs that are not on screen, which report `TAB_HIDDEN` immediately instead of timing out. Agents continue with page reads instead. Showing screenshots requires an image-capable model and compatible attachment storage.

The plugin uses internal DSH APIs that may change with app updates. Browser state is temporary. Reloading the plugin discards its own pages; native tabs remain owned by DSH. Selectors don’t reach into cross-origin frames (use the `f<n>:` refs from `read` or `find` instead), and dragging between frames isn’t supported. Browser permission dialogs aren’t supported, and DSH itself cancels native downloads.

## Development

Requires Node.js 22+:

```sh
npm ci
npm test
npm run format:check
npm run check:dsh   # verify the installed DSH still has every integration point
```

See [development notes](docs/development.md) for architecture, local installation, diagnostics, and live tests.

[ISC license](LICENSE)
