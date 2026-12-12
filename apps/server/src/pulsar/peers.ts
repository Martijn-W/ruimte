import { wait } from '@adecore/utils/async';
import { channelBinding, DIRECT_ATTEMPT_TIMEOUT_MS, DIRECT_CHANNEL_LABEL, DIRECT_STREAM_COMPRESSION } from '@ruimte/contracts';
import type { IceServer, SignalEnvelope } from '@ruimte/pulsar';
import type { RTCPeerConnection } from 'werift';
import { bestEffort } from '../best-effort.ts';
import { errorText } from '../error-text.ts';
import type { ClientAccess } from '../wire.ts';
import { directChannel, fromWerift, type DirectChannel } from './data-channel.ts';

// Attempts that have not opened their channel yet, over every caller together.
const MAX_OPEN_ATTEMPTS = 32;
const INITIAL_GATHER_MS = 250;

interface DirectPeersOptions {
    /* The STUN and TURN servers for one attempt, asked per offer because TURN credentials expire; empty gathers host candidates only. */
    iceServers(): IceServer[];
    // The UDP ports ICE binds, for a daemon behind a firewall or a container that publishes a range.
    portRange: [number, number] | null;
    // Addresses to announce as host candidates on top of the interfaces, such as the address a container is published on.
    hostAddresses: string[];
    /* The handshake on a channel that just opened; null refuses it. */
    authenticate(channel: DirectChannel, binding: string, remoteAddress: string | null): Promise<ClientAccess | null>;
    open(channel: DirectChannel, access: ClientAccess): void;
    attemptTimeoutMs?: number;
    log?: Pick<Console, 'log' | 'warn'>;
    /* werift's peer connection unless a test says otherwise. */
    createPeer?(configuration: PeerConfiguration): RTCPeerConnection;
}

type PeerConfiguration = ConstructorParameters<typeof RTCPeerConnection>[0];

// Loaded on the first offer: werift weighs more on the boot than any other module, for a connection that may never come.
async function weriftPeer(): Promise<(configuration: PeerConfiguration) => RTCPeerConnection> {
    const { RTCPeerConnection: Peer } = await import('werift');
    return (configuration) => new Peer(configuration);
}

interface Attempt {
    peer: RTCPeerConnection;
    startedAt: number;
    answeredAt: number;
    timer: ReturnType<typeof setTimeout> | null;
    channel: DirectChannel | null;
}

/*
 * The daemon's end of every direct connection. It answers offers and nothing else: the client is the
 * side that knows it wants a channel, and the side a broker will route from. Where a signal came from
 * is none of its business; `receive` takes one and a function that sends the reply back the same way,
 * so the socket that carries them today and the broker that will tomorrow both fit.
 */
export class DirectPeers {
    private readonly options: DirectPeersOptions;
    private readonly attempts = new Map<string, Attempt>();
    private readonly log: Pick<Console, 'log' | 'warn'>;

    constructor(options: DirectPeersOptions) {
        this.options = options;
        this.log = options.log ?? console;
    }

    receive(envelope: SignalEnvelope, reply: (envelope: SignalEnvelope) => void): void {
        const { connectionId, signal } = envelope;
        switch (signal.kind) {
            case 'offer':
                void this.answer(connectionId, signal.sdp, reply).catch((e) => {
                    this.log.warn('Answering a direct connection failed:', errorText(e));
                    this.end(connectionId, 'answering failed');
                });
                return;
            case 'candidate': {
                const attempt = this.attempts.get(connectionId);
                // An empty candidate only says the other side is done trickling; everything this side needs is already in.
                if (attempt && signal.candidate !== '') {
                    void bestEffort(
                        'attempt.peer.addIceCandidate',
                        attempt.peer.addIceCandidate({
                            candidate: signal.candidate,
                            sdpMid: signal.sdpMid ?? undefined,
                            sdpMLineIndex: signal.sdpMLineIndex ?? undefined
                        })
                    );
                }
                return;
            }
            case 'close':
                this.end(connectionId, 'the client closed it');
                return;
            case 'answer':
                // This side never offers, so an answer belongs to nothing here.
                return;
        }
    }

    /* How many attempts and channels are alive; for tests and diagnostics. */
    get size(): number {
        return this.attempts.size;
    }

    closeAll(): void {
        for (const connectionId of [...this.attempts.keys()]) {
            this.end(connectionId, 'the daemon is shutting down');
        }
    }

    private async answer(connectionId: string, offerSdp: string, reply: (envelope: SignalEnvelope) => void): Promise<void> {
        const startedAt = performance.now();
        // Before the checks, so nothing awaits between them and the attempt they let in.
        const createPeer = this.options.createPeer ?? (await weriftPeer());
        if (this.attempts.has(connectionId)) {
            return;
        }
        const opening = [...this.attempts.values()].filter((attempt) => attempt.timer !== null).length;
        if (opening >= MAX_OPEN_ATTEMPTS) {
            reply({ connectionId, signal: { kind: 'close', reason: 'declined' } });
            return;
        }
        const peer = createPeer({
            iceServers: this.options.iceServers(),
            iceUseDefaultStunServer: false,
            icePortRange: this.options.portRange ?? undefined,
            iceAdditionalHostAddresses: this.options.hostAddresses.length > 0 ? this.options.hostAddresses : undefined
        });
        const timeoutMs = this.options.attemptTimeoutMs ?? DIRECT_ATTEMPT_TIMEOUT_MS;
        const attempt: Attempt = {
            peer,
            startedAt,
            answeredAt: 0,
            channel: null,
            timer: setTimeout(() => {
                reply({ connectionId, signal: { kind: 'close', reason: 'timeout' } });
                this.end(connectionId, `did not open in time (${Math.round(timeoutMs / 1000)} s)`);
            }, timeoutMs)
        };
        this.attempts.set(connectionId, attempt);
        const current = () => this.attempts.get(connectionId) === attempt;

        peer.connectionStateChange.subscribe((state) => {
            if (!current()) {
                return;
            }

            if (state === 'failed') {
                // werift fails a pair that had no answer to its consent checks for 30 seconds (RFC 7675), as well as one that never connected.
                this.end(
                    connectionId,
                    attempt.timer === null ? 'ICE failed: the client stopped answering consent checks' : 'ICE failed before the channel opened'
                );
            } else if (state === 'closed') {
                this.end(connectionId, 'the peer connection closed');
            }
        });

        let binding: string | null = null;
        peer.onDataChannel.subscribe((raw) => {
            if (!current() || attempt.channel !== null || raw.label !== DIRECT_CHANNEL_LABEL || binding === null) {
                raw.close();
                return;
            }
            const channel = directChannel(fromWerift(raw));
            attempt.channel = channel;

            channel.onClose(() => {
                if (current()) {
                    this.end(connectionId, 'the channel closed');
                }
            });

            void this.admit(connectionId, attempt, channel, binding, raw).catch((e) => {
                if (current()) {
                    this.log.warn('Letting a direct connection in failed:', errorText(e));
                    this.end(connectionId, 'the handshake failed');
                }
            });
        });

        try {
            await peer.setRemoteDescription({ type: 'offer', sdp: offerSdp });
            const answer = await peer.createAnswer();

            if (peer.canTrickleIceCandidates) {
                await gatherInitialRoutes(peer);
            }

            if (!current()) {
                return;
            }

            await peer.setLocalDescription(answer);

            if (!current()) {
                return;
            }

            const answerSdp = peer.localDescription?.sdp;

            if (!answerSdp) {
                this.end(connectionId, 'no answer to send');

                return;
            }

            binding = channelBinding(offerSdp, answerSdp);
            attempt.answeredAt = performance.now();
            reply({ connectionId, signal: { kind: 'answer', sdp: answerSdp } });

            if (peer.canTrickleIceCandidates && peer.iceGatheringState !== 'complete') {
                const subscription = peer.onIceCandidate.subscribe((route) => {
                    if (!route || attempt.channel || !current()) {
                        subscription.unSubscribe();

                        return;
                    }

                    const { candidate, sdpMid = null, sdpMLineIndex = null } = route;

                    try {
                        reply({ connectionId, signal: { kind: 'candidate', candidate, sdpMid, sdpMLineIndex } });
                    } catch (e) {
                        this.log.warn('Sending a direct connection candidate failed:', errorText(e));
                    }
                });
            }
        } catch (e) {
            if (!current()) {
                return;
            }

            this.log.warn('Answering a direct connection failed:', errorText(e));
            reply({ connectionId, signal: { kind: 'close', reason: 'failed' } });
            this.end(connectionId, 'answering failed');
        }
    }

    private async admit(connectionId: string, attempt: Attempt, channel: DirectChannel, binding: string, raw: { readyState: string }): Promise<void> {
        // werift hands the channel over a moment before it marks it open, and the challenge cannot go out before that.
        await until(() => raw.readyState === 'open' || this.attempts.get(connectionId) !== attempt);
        if (this.attempts.get(connectionId) !== attempt) {
            return;
        }
        const channelAt = performance.now();
        const access = await this.options.authenticate(channel, binding, remoteAddressOf(attempt.peer));
        if (this.attempts.get(connectionId) !== attempt) {
            return;
        }
        if (access === null) {
            // The refusal closes the channel once it has left, and that close ends the attempt.
            return;
        }
        if (attempt.timer) {
            clearTimeout(attempt.timer);
            attempt.timer = null;
        }

        const answerMs = Math.round(attempt.answeredAt - attempt.startedAt);
        const channelMs = Math.round(channelAt - attempt.answeredAt);
        const handshakeMs = Math.round(performance.now() - channelAt);
        const compressionLabel = channel.compression === DIRECT_STREAM_COMPRESSION ? ', deflate-stream' : channel.deflating ? ', deflate' : '';
        const phases = `answer ${answerMs} ms, channel ${channelMs} ms, handshake ${handshakeMs} ms`;
        this.log.log(`Direct connection ${tagOf(connectionId)} opened (${access.reachability}${compressionLabel}, ${phases}, ${this.attempts.size} alive)`);
        this.options.open(channel, access);
    }

    private end(connectionId: string, reason: string): void {
        const attempt = this.attempts.get(connectionId);
        if (!attempt) {
            return;
        }
        this.attempts.delete(connectionId);
        this.log.log(`Direct connection ${tagOf(connectionId)} ended: ${reason} (${this.attempts.size} alive)`);
        if (attempt.timer) {
            clearTimeout(attempt.timer);
        }
        attempt.channel?.close(1000, 'Connection ended');
        void bestEffort('attempt.peer.close', attempt.peer.close());
    }
}

// Enough of the id to follow one connection through the log without printing the whole of it.
function tagOf(connectionId: string): string {
    return connectionId.slice(0, 8);
}

async function until(ready: () => boolean): Promise<void> {
    while (!ready()) {
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

// werift waits for every gather it starts inside setLocalDescription, including TURN retries.
// Start them first so it can check the routes in the answer while the rest keep gathering.
async function gatherInitialRoutes(peer: RTCPeerConnection): Promise<void> {
    const gathering = Promise.allSettled(peer.iceTransports.map((transport) => transport.gather()));
    const timer = new AbortController();
    await Promise.race([gathering, wait(INITIAL_GATHER_MS, timer.signal)]);
    timer.abort();
}

/* The address the nominated candidate pair talks to, which is all `reachability` goes on; never proof of anything. */
function remoteAddressOf(peer: RTCPeerConnection): string | null {
    try {
        return peer.iceTransports[0]?.connection.nominated?.remoteAddr[0] ?? null;
    } catch {
        return null;
    }
}
