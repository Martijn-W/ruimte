import type { Server, WebSocketHandler } from 'bun';
import {
    EXTENSION_LINK_PATH,
    EXTENSION_UNLINK_PATH,
    MACHINE_HEALTH_PATH,
    MACHINE_LEAVE_ACCOUNT_PATH,
    MACHINE_LINK_PATH,
    MACHINE_NOTIFY_PATH,
    MACHINE_PROOF_PATH,
    MACHINE_REGISTRATION_PATH,
    MACHINE_STATUS_CHECK_QUERY,
    MACHINE_SHUTDOWN_PATH,
    MACHINE_STATUS_PATH,
    MACHINE_VOICE_KEY_PATH,
    MACHINE_WORK_PATH,
    PROTOCOL_PARAM,
    PROTOCOL_REFUSED_CLOSE_CODE,
    acceptsOfferedProtocol,
    protocolRefusalReason,
    type HealthResult,
    type MachineStatus
} from '@ruimte/contracts';
import { AccountSchema } from '@ruimte/pulsar';
import { z } from 'zod';
import type { ServerActions } from '../actions/server-actions.ts';
import type { AgentHost } from '../agent-calls/host.ts';
import { crossOriginHeaders, decideAccess, handleLocalTicketRequest, isOwner, preflightHeaders, withHeaders } from '../auth/access.ts';
import { handleLocalProofRequest } from '../auth/local-proof.ts';
import { MachineAccountError, signForAccount, signLinkRequest } from '../auth/registration.ts';
import { SOCKET_BACKPRESSURE_LIMIT } from '../backpressure.ts';
import { ATTACHMENTS_PATH, handleAttachmentRequest } from '../chat/attachment-route.ts';
import type { ServerConfig } from '../config.ts';
import { socketChannel, socketCloseLine } from '../connection.ts';
import { hookContext } from '../context/context-note.ts';
import { chatFolders, shotFolders } from '../disk/agent-folders.ts';
import { errorText } from '../error-text.ts';
import type { ExtensionHost } from '../extensions/extension-host.ts';
import { FS_FILE_PATH, handleFsFileRequest } from '../fs/file-route.ts';
import { PAIRING_REMOVED } from '../handlers/auth.ts';
import { answerRoute, type Route } from '../http-routes.ts';
import type { Tool } from '../mcp/catalog.ts';
import { handleMcpRequest, MCP_PATH, MCP_REQUEST_TIMEOUT_S } from '../mcp/mcp-route.ts';
import { handleProjectRequest, PROJECTS_PATH } from '../projects/icon-route.ts';
import { standsOffCanvas } from '../projects/project-index.ts';
import { hookTellsTools } from '../providers/launch.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import { handleMachineNotify } from '../push/notify-route.ts';
import { HOOKS_PATH, handleHookRequest } from '../sessions/hook-receiver.ts';
import { handleLiveStreamRequest, LIVE_STREAM_PATH } from '../streams/http-stream.ts';
import { refuseTunnelled } from '../tunnels/external-gate.ts';
import { BUILD, VERSION } from '../version.ts';
import { handleVoiceKeyRequest } from '../voice/key-route.ts';
import type { ClientAccess } from '../wire.ts';
import type { AgentStores, AgentsBundle } from './agents.ts';
import type { ArtifactsBundle } from './artifacts.ts';
import type { ClientsBundle } from './clients.ts';
import type { DevicesBundle } from './devices.ts';
import type { MachineBundle } from './machine.ts';
import type { NetworkBundle } from './network.ts';
import type { PowerBundle } from './power.ts';
import type { ProcessesBundle } from './processes.ts';
import type { ProjectsBundle } from './projects.ts';
import type { DaemonRuntime } from './runtime.ts';
import type { VoiceBundle } from './voice.ts';

// Where a client of before account-only paired and signed for a ticket over HTTP; each answers that pairing links are gone.
const LEGACY_PAIRING_PATHS = ['/auth/pair', '/auth/pairing-token', '/auth/challenge', '/auth/ticket'];
const RegistrationRequestSchema = z.object({ accountId: AccountSchema.shape.id });
// `owner` is the token of one `extension dev` run, so its Ctrl-C ends only the link it set itself.
const ExtensionLinkSchema = z.object({ folder: z.string().min(1), owner: z.string().min(1).optional() });
const ExtensionUnlinkSchema = z.object({ id: z.string().min(1), owner: z.string().min(1).optional() });

// Past anything a hook or a tool call sends, a visual of 16 MiB with its JSON escaping included, and what any other request may declare.
const MAX_REQUEST_BODY_BYTES = 24 * 1024 * 1024;
// A model an agent attaches, 50 MiB as base64 with its other fields; the MCP route checks the token before it reads the body. Also the server's ceiling.
const MAX_MCP_BODY_BYTES = 72 * 1024 * 1024;

export type SocketData = ClientAccess & { protocolRefused: boolean; ticket: string | null };

export interface HttpInput {
    requestStop: () => void;
    runtime: DaemonRuntime;
    machine: MachineBundle;
    stores: AgentStores;
    agents: AgentsBundle;
    providers: ProviderRegistry;
    projects: ProjectsBundle;
    devices: DevicesBundle;
    processes: ProcessesBundle;
    power: PowerBundle;
    network: NetworkBundle;
    clients: ClientsBundle;
    agentHost: AgentHost;
    actions: ServerActions;
    tools: readonly Tool[];
    voice: VoiceBundle;
    artifacts: ArtifactsBundle;
    extensions: ExtensionHost;
}

/* Every HTTP route and the upgrade, before the cross-origin headers the desktop app's page needs. */
function daemonRoutes(input: HttpInput): Route<SocketData>[] {
    const { runtime, machine, stores, agents, providers, projects, devices, processes, power, network, clients, agentHost, voice } = input;
    const { config } = runtime;
    const { extensions } = input;
    const { identity, auth, handshake, access, machineHome } = machine;
    const { sessions, chatManager, context } = agents;
    const { brokerSwitch } = network;
    // What a route only the local secret reaches answers before it does anything: null to go on.
    const refuseUnlessOwner = async (request: Request, remote: string, method: 'GET' | 'POST'): Promise<Response | null> => {
        if (request.method !== method) {
            return new Response('Method not allowed', { status: 405 });
        }
        const decision = await decideAccess(request, remote, access, 'local');
        return decision.ok && isOwner(decision.access) ? null : new Response('Forbidden', { status: 403 });
    };
    return [
        {
            exact: [MACHINE_HEALTH_PATH],
            handle: ({ request }) => {
                if (request.method !== 'GET') {
                    return new Response('Method not allowed', { status: 405 });
                }
                return Response.json({ ok: true, version: VERSION, build: BUILD, service: config.underService } satisfies HealthResult);
            }
        },
        {
            exact: [MACHINE_PROOF_PATH],
            handle: ({ request, server }) => handleLocalProofRequest(request, { localSecret: access.localSecret, port: server.port ?? config.port })
        },
        // todo(bas): drop with `PAIRING_REMOVED` one release after pairing links went.
        { exact: LEGACY_PAIRING_PATHS, handle: () => new Response(PAIRING_REMOVED, { status: 410 }) },
        { exact: ['/auth/local-ticket'], handle: ({ request }) => handleLocalTicketRequest(request, access, handshake) },
        {
            exact: [MACHINE_WORK_PATH],
            // The desktop app asks before it restarts the service, and nobody else needs to know.
            handle: async ({ request, remote }) => (await refuseUnlessOwner(request, remote, 'GET')) ?? Response.json(processes.machineWork())
        },
        {
            exact: [MACHINE_VOICE_KEY_PATH],
            handle: ({ request, remote }) => handleVoiceKeyRequest(request, remote, access, voice.keys)
        },
        {
            exact: [MACHINE_LEAVE_ACCOUNT_PATH],
            handle: async ({ request, remote }) => {
                const refused = await refuseUnlessOwner(request, remote, 'POST');
                if (refused) {
                    return refused;
                }
                const revoked = await auth.leaveAccount();
                revoked.forEach(clients.disconnectSession);
                return Response.json({ revoked: revoked.length });
            }
        },
        { exact: [MACHINE_NOTIFY_PATH], handle: ({ request, remote }) => handleMachineNotify(request, remote, access, agentHost.messages) },
        {
            exact: [MACHINE_SHUTDOWN_PATH],
            handle: async ({ request, remote }) => {
                const refused = await refuseUnlessOwner(request, remote, 'POST');
                if (refused) {
                    return refused;
                }
                input.requestStop();
                return new Response(null, { status: 202 });
            }
        },
        {
            exact: [MACHINE_STATUS_PATH],
            // `ruimte status` on the local secret; a client sees the same through `endpoint.info`.
            handle: async ({ request, remote, url }) => {
                const refused = await refuseUnlessOwner(request, remote, 'GET');
                if (refused) {
                    return refused;
                }
                const reach = url.searchParams.has(MACHINE_STATUS_CHECK_QUERY) ? await network.reach.check() : await network.reach.current();
                const binding = await auth.accountBinding();
                const { keepAwake, closedLid } = power;
                return Response.json({
                    version: VERSION,
                    service: config.underService,
                    label: identity.label,
                    onAccount: binding !== undefined && binding !== null,
                    broker: { url: brokerSwitch.describe().brokerUrl, connected: brokerSwitch.isReady },
                    ...network.describeLanDoor(),
                    keepAwake: {
                        mode: identity.keepAwake,
                        onBattery: identity.keepAwakeOnBattery,
                        holding: keepAwake.holding,
                        lid: closedLid.available ? { on: identity.keepAwakeLidClosed, rule: await closedLid.refreshRule(), holding: closedLid.holding } : null
                    },
                    reach
                } satisfies MachineStatus);
            }
        },
        {
            exact: [EXTENSION_LINK_PATH, EXTENSION_UNLINK_PATH],
            // `ruimte extension dev` on the local secret, which is the only way a folder starts running here.
            handle: async ({ request, url, remote }) => {
                const refused = await refuseUnlessOwner(request, remote, 'POST');
                if (refused) {
                    return refused;
                }
                const body: unknown = await request.json().catch(() => null);
                try {
                    if (url.pathname === EXTENSION_LINK_PATH) {
                        const parsed = ExtensionLinkSchema.safeParse(body);
                        return parsed.success
                            ? Response.json({ id: await extensions.linked(parsed.data.folder, parsed.data.owner) })
                            : new Response('Expected a folder', { status: 400 });
                    }
                    const parsed = ExtensionUnlinkSchema.safeParse(body);
                    if (!parsed.success) {
                        return new Response('Expected an id', { status: 400 });
                    }
                    await extensions.unlink(parsed.data.id, parsed.data.owner);
                    return Response.json({});
                } catch (e) {
                    return Response.json({ message: errorText(e) }, { status: 422 });
                }
            }
        },
        {
            exact: [MACHINE_LINK_PATH, MACHINE_REGISTRATION_PATH],
            // `ruimte login` on the local secret: the machine signs, the terminal talks to the address book.
            handle: async ({ request, url, remote }) => {
                const refused = await refuseUnlessOwner(request, remote, 'POST');
                if (refused) {
                    return refused;
                }
                const { brokerUrl } = brokerSwitch.describe();
                if (url.pathname === MACHINE_LINK_PATH) {
                    return Response.json(signLinkRequest(identity, brokerUrl));
                }
                const parsed = RegistrationRequestSchema.safeParse(await request.json().catch(() => null));
                if (!parsed.success) {
                    return new Response('Expected an account id', { status: 400 });
                }
                try {
                    return Response.json(await signForAccount(auth, identity, brokerUrl, parsed.data.accountId, clients.disconnectSession));
                } catch (e) {
                    if (e instanceof MachineAccountError) {
                        return Response.json({ code: e.code, message: e.message }, { status: 409 });
                    }
                    throw e;
                }
            }
        },
        {
            exact: ['/ws'],
            handle: async ({ request, url, remote, server }) => {
                const decision = await decideAccess(request, remote, access, 'socket');
                if (!decision.ok) {
                    return new Response(decision.reason, { status: decision.status });
                }
                // Upgraded and then closed, since a browser reads the code and reason of a close but never the status of a refused upgrade.
                const protocolRefused = !acceptsOfferedProtocol(url.searchParams.get(PROTOCOL_PARAM));
                if (server.upgrade(request, { data: { ...decision.access, protocolRefused, ticket: decision.ticket ?? null } })) {
                    return undefined;
                }
                if (decision.ticket !== undefined) {
                    handshake.socketClosed(decision.ticket);
                }
                return new Response('Expected a WebSocket upgrade', { status: 426 });
            }
        },
        {
            below: ATTACHMENTS_PATH,
            handle: ({ request, url, remote }) => handleAttachmentRequest(request, url, remote, access, (chatId, id) => chatManager.findAttachment(chatId, id))
        },
        { below: PROJECTS_PATH, handle: ({ request, url, remote }) => handleProjectRequest(request, url, remote, access, projects.store) },
        { exact: [FS_FILE_PATH], handle: ({ request, url, remote }) => handleFsFileRequest(request, url, remote, access, machineHome) },
        {
            below: LIVE_STREAM_PATH,
            handle: ({ request, url, remote, server }) => {
                // Static streams send no bytes while unchanged, so Bun's idle timeout must not drop them.
                server.timeout(request, 0);
                return handleLiveStreamRequest(request, url, remote, access, devices.liveStreams, () => identity.streamingAllowed);
            }
        },
        {
            below: HOOKS_PATH,
            handle: ({ request, url }) =>
                handleHookRequest(request, url.pathname, sessions, (token, event, kind) => {
                    const sessionId = sessions.sessionIdForToken(token);
                    if (!sessionId) {
                        return null;
                    }
                    // Asked on every event that can carry an answer, so the memory of what this
                    // agent was told keeps up with its turns even where nothing is printed.
                    const changed = context.changeSince(sessionId);
                    const tools = hookTellsTools(providers.get(kind), sessions.get(sessionId)?.launch);
                    return hookContext(event, context.list(sessionId), {
                        changed,
                        messages: agents.messagesFor(sessionId),
                        depth: stores.lineage.depthOf(sessionId),
                        standalone: standsOffCanvas(projects.store.index.locate(sessionId)),
                        tools,
                        computer: devices.computer.usable,
                        reach: identity.reachOpenProjects
                    });
                })
        },
        {
            exact: [MCP_PATH],
            bodyBytes: MAX_MCP_BODY_BYTES,
            handle: ({ request, server }) => {
                server.timeout(request, MCP_REQUEST_TIMEOUT_S);
                return handleMcpRequest(request, {
                    targetForToken: agents.targetForToken,
                    host: agentHost,
                    actions: input.actions,
                    tools: input.tools,
                    uploads: input.artifacts.artifacts,
                    callerFolders: (caller) => chatFolders(config.home, caller),
                    shotFolders: shotFolders(config.home)
                });
            }
        }
    ];
}

type DoorwayServer = Server<SocketData>;

interface DoorwayHandlers {
    /* Undefined once a socket took the request over, which is an answer of its own and never the starting one. */
    fetch(request: Request, server: DoorwayServer): Promise<Response | undefined>;
    websocket: Required<Pick<WebSocketHandler<SocketData>, 'open' | 'drain' | 'message' | 'close'>>;
}

/*
 * What the port answers while the daemon wires itself. The health path says this is a Ruimte machine
 * that is starting, so a second `ruimte` or the desktop app waits for it instead of taking the port
 * for another program; every other path is plain `503`.
 */
export function startingResponse(request: Request): Response {
    if (request.method === 'GET' && new URL(request.url).pathname === MACHINE_HEALTH_PATH) {
        return Response.json({ ok: true, version: VERSION, build: BUILD, starting: true } satisfies HealthResult, { status: 503 });
    }

    return new Response('The machine is starting', { status: 503 });
}

/*
 * The daemon's port, held from the first moment of boot, so that every URL an agent or a hook is
 * told is known before anything is wired. It answers `503` until `answer` hands it the routes, and
 * a socket cannot upgrade before then.
 */
interface Doorway {
    readonly server: DoorwayServer;
    readonly port: number;
    readonly hostname: string;
    answer(input: HttpInput): void;
}

/*
 * The API is never a tunnel target, also not while it starts: a request Cloudflare's edge forwarded carries
 * these headers, and they only ever refuse, before the routes or the starting answer say anything.
 */
export function answerDoorway(handlers: DoorwayHandlers | null, request: Request, server: DoorwayServer): Response | undefined | Promise<Response | undefined> {
    const tunnelled = refuseTunnelled(request);

    if (tunnelled !== null) {
        return tunnelled;
    }

    return handlers === null ? startingResponse(request) : handlers.fetch(request, server);
}

export function listenFirst(config: ServerConfig): Doorway {
    let handlers: DoorwayHandlers | null = null;
    const server = Bun.serve<SocketData>({
        hostname: config.host,
        port: config.port,
        maxRequestBodySize: MAX_MCP_BODY_BYTES,
        fetch: (request, server) => answerDoorway(handlers, request, server),
        websocket: {
            backpressureLimit: SOCKET_BACKPRESSURE_LIMIT,
            closeOnBackpressureLimit: true,
            open: (ws) => handlers?.websocket.open(ws),
            drain: (ws) => handlers?.websocket.drain(ws),
            message: (ws, message) => handlers?.websocket.message(ws, message),
            close: (ws, code, reason) => handlers?.websocket.close(ws, code, reason)
        }
    });
    return {
        server,
        port: server.port ?? config.port,
        hostname: server.hostname ?? config.host,
        answer(input) {
            handlers = daemonHandlers(input);
        }
    };
}

/* Every HTTP route, and every client socket from its upgrade to its close. */
function daemonHandlers(input: HttpInput): DoorwayHandlers {
    const { handshake } = input.machine;
    const { sockets, open } = input.clients;
    const routes = daemonRoutes(input);
    return {
        async fetch(request, server) {
            const cors = crossOriginHeaders(request);
            if (cors !== null && request.method === 'OPTIONS') {
                return new Response(null, { status: 204, headers: preflightHeaders(cors) });
            }
            const response = await answerRoute(routes, request, server, MAX_REQUEST_BODY_BYTES);
            return cors === null || response === undefined ? response : withHeaders(response, cors);
        },
        websocket: {
            open(ws) {
                if (ws.data.protocolRefused) {
                    ws.close(PROTOCOL_REFUSED_CLOSE_CODE, protocolRefusalReason());
                    return;
                }
                const channel = socketChannel(ws);
                sockets.set(ws, { channel, connection: open(channel, ws.data) });
            },
            drain(ws) {
                // The socket has room again: every session that lost output gets a fresh screen.
                sockets.get(ws)?.channel.drained();
            },
            message(ws, message) {
                sockets.get(ws)?.connection.receive(message);
            },
            close(ws, code, reason) {
                if (ws.data.ticket !== null) {
                    handshake.socketClosed(ws.data.ticket);
                }
                const state = sockets.get(ws);
                if (!state) {
                    return;
                }
                const line = socketCloseLine(code, reason, state.channel.queuedPeak());
                if (line !== null) {
                    console.log(line);
                }
                sockets.delete(ws);
                state.channel.closed();
            }
        }
    };
}
