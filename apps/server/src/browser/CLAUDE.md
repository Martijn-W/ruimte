# Browser nodes

The page in the desktop app: `apps/client/src/browser/CLAUDE.md`. The tools: `apps/server/src/tools/browser-tools.ts`.

- A browser node's page lives where it is shown: a `<webview>` in the desktop client, or a page on the daemon for a client without a browser. The daemon reaches the first only while that client holds it (`browser.hold`, `browser.drive`) and drives both through `drive.ts`. Nobody holding the page is an answer, never an error.

## Product rules

Decisions the code cannot show. Do not reverse one without asking Bas.

- A loopback port of the machine reaches the person's own devices through the machine connection while the machine's `devicesOpenLocalServers` switch is on, without asking per port, by Bas's choice (December 15, 2026, replacing the port grants of the same day). The switch is on by default, lives in `endpoint.json` and only the local secret changes it. A stream names one literal loopback address (`127.0.0.1` or `::1`, never a hostname, and never the other family after a failure) and one port, and never a port Ruimte listens on (`apps/server/src/ports/reserved-ports.ts`: the API, the door on the local network, the external listener, the well-known ports of both Ruimte homes, the desktop's sign-in callback, which listens only on `SIGN_IN_PORTS` for that reason, and the proxies Ruimte runs).
- Turning the switch off ends every open stream. No agent opens a port, and a peer machine gets no `port.*` request. A browser outside Ruimte uses a Tunnels hostname (`apps/server/src/tunnels`); the switch makes no hostname and a hostname changes nothing about the switch.
- The desktop app on another computer opens a `localhost` address of a project on this machine the same way, by Bas's choice (December 15, 2026): a browser node of that project gets a session per machine in the shell whose proxy carries the page over the window's link (`apps/desktop/src/machine-ports`). A browser node of a project on the desktop's own machine keeps that computer's own localhost.
- The first release carries HTTP and WebSocket on the port, as credited streams over the direct channel and never over the broker or the door on the local network. A page of a local server reaches nothing else: an asset from another origin is refused with a message and never fetched on the device's own network. In the desktop app a page that goes to another site goes on in the session every other page uses, and starts its history over there.
- A browser node is driven only over a line to the agent, and only by address: where the page goes, its history and a picture of it (the `browser_*` tools), never a click, keystroke or scroll. The one exception to the line is a chat view, which drives any browser node of the canvas it names with `--view` (`src/canvas/chat-view.ts`).
