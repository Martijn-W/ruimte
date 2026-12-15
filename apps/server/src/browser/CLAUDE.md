# Browser nodes

The page in the desktop app: `apps/client/src/browser/CLAUDE.md`. The tools: `apps/server/src/tools/browser-tools.ts`.

- A browser node's page lives where it is shown: a `<webview>` in the desktop client, or a page on the daemon for a client without a browser. The daemon reaches the first only while that client holds it (`browser.hold`, `browser.drive`) and drives both through `drive.ts`. Nobody holding the page is an answer, never an error.

## Product rules

Decisions the code cannot show. Do not reverse one without asking Bas.

- A development port reaches the person's iPhone through the machine connection only on a port grant (`apps/server/src/ports`), by Bas's choice (December 15, 2026). A grant names one project, one literal loopback address (`127.0.0.1` or `::1`, never a hostname, and never the other family after a failure) and one port. It is stored under `$RUIMTE_HOME/ports` until a person revokes it and survives a restart. Discovery (`browser.devServers`), a launch's port and a URL in a project file grant nothing, and a grant never names a port Ruimte listens on.
- Only the local secret shares, revokes or declines a port. Another client of the account asks for one (`port.ask`); an ask grants nothing, waits in memory until a person on the machine shares or declines it, and the newest 16 stay. No agent shares a port, and a peer machine gets no `port.*` request. Another desktop app, or a browser outside Ruimte, uses a Tunnels hostname (`apps/server/src/tunnels`); a grant makes no hostname and a hostname makes no grant.
- The first release carries HTTP and WebSocket on the granted port, as credited streams over the direct channel and never over the broker or the door on the local network. A page of a shared port reaches nothing else: an asset from another origin is refused with a message and never fetched on the phone's own network.
- A browser node is driven only over a line to the agent, and only by address: where the page goes, its history and a picture of it (the `browser_*` tools), never a click, keystroke or scroll. The one exception to the line is a chat view, which drives any browser node of the canvas it names with `--view` (`src/canvas/chat-view.ts`).
