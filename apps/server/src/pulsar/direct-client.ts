import { randomBytes } from 'node:crypto';
import { CodedError } from '@adecore/agents';
import { wait, withTimeout } from '@adecore/utils/async';
import {
    BinaryFrameAssembler,
    ChannelLiveness,
    channelBinding,
    decodePeerPieceReply,
    DIRECT_ATTEMPT_TIMEOUT_MS,
    DIRECT_COMPRESSION,
    DIRECT_PING_TICK_MS,
    DIRECT_STREAM_COMPRESSION,
    ICE_GATHER_TIMEOUT_MS,
    directPingFrame,
    DIRECT_CHANNEL_LABEL,
    daemonProvedItself,
    keyProofFrame,
    PEER_PIECE_REPLY_MAX_BYTES,
    parseHandshakeFrame,
    secretProofFrame,
    type DirectChallengeFrame,
    type DirectCompression,
    type DirectProofFrame
} from '@ruimte/contracts';
import type { IceServer, SignalEnvelope, SignalOfferAccess } from '@ruimte/pulsar';
import { verifySignature } from '@ruimte/pulsar/verify-node';
import { RTCPeerConnection, type RTCDataChannel, type RTCIceCandidateInit } from 'werift';
import { signMessage } from '../auth/keys.ts';
import { bestEffort } from '../best-effort.ts';
import { AUTHENTICATED_FRAME_CHARS, directChannel, fromWerift, UNAUTHENTICATED_FRAME_CHARS, type DirectChannel } from './data-channel.ts';

// How long a close waits for the channel's stream reset to be answered before the peer goes anyway.
const CLOSE_GRACE_MS = 2_000;

export type PeerPieceAnswer = { kind: 'binary'; size: number; offset: number; bytes: Uint8Array<ArrayBuffer> } | { kind: 'json'; result: unknown };

export type DirectCredential =
    | { kind: 'key'; publicKey: string; privateKey: string; daemonId: string; daemonPublicKey: string }
    // A key this process only signs with and never holds, such as the peer key behind `PeerKey`.
    | { kind: 'signer'; publicKey: string; sign(message: string): string | Promise<string>; daemonId: string; daemonPublicKey: string }
    | { kind: 'secret'; secret: string; daemonId: string }
    // No proof at all: answers the challenge with a request, which is what a client that skips the handshake does.
    | { kind: 'none' };

interface DirectClientOptions {
    stunServers: string[];
    /* ICE servers with their credentials, such as the broker's TURN; used in place of `stunServers` when given. */
    iceServers?: IceServer[];
    /* Sends a signal towards the daemon; whatever it answers goes into `receiveSignal`. */
    signal(envelope: SignalEnvelope): void;
    credential: DirectCredential;
    /* A statement for a machine this key never paired with, carried in the offer the way the app does. */
    access?: SignalOfferAccess;
    timeoutMs?: number;
    /* Pings a quiet channel the way the app does, and closes it when nothing answers; off unless asked. */
    ping?: { idleMs?: number; timeoutMs?: number };
}

interface Pending {
    resolve(value: unknown): void;
    reject(reason: Error): void;
    peerPiece?: true;
}

/*
 * The client side of a direct connection outside a browser, on werift: the link of one daemon to
 * another (`remote/peer-connection.ts`), the Docker bench, the probe and the tests. The app uses the
 * browser's own `RTCPeerConnection` (`WebRtcLink` in the client), which speaks the same frames.
 */
export class DirectClient {
    readonly connectionId = randomBytes(12).toString('base64url');
    readonly timings = { channelOpenMs: 0, authenticatedMs: 0 };
    private readonly options: DirectClientOptions;
    private readonly peer: RTCPeerConnection;
    private readonly pending = new Map<string, Pending>();
    private readonly frameListeners = new Set<(frame: string) => void>();
    private readonly binaryAssembler = new BinaryFrameAssembler();
    private channel: DirectChannel | null = null;
    private raw: RTCDataChannel | null = null;
    private closing = false;
    private offerSdp: string | null = null;
    private pendingCandidates: RTCIceCandidateInit[] | null = [];
    private answered: (sdp: string) => void = () => undefined;
    private refused: (reason: string) => void = () => undefined;
    private nextId = 1;
    private liveness: ChannelLiveness | null = null;
    private livenessTimer: ReturnType<typeof setInterval> | null = null;
    private readonly lostListeners = new Set<() => void>();

    constructor(options: DirectClientOptions) {
        this.options = options;

        this.peer = new RTCPeerConnection({
            iceServers: options.iceServers ?? options.stunServers.map((urls) => ({ urls })),
            iceUseDefaultStunServer: false
        });
    }

    receiveSignal({ connectionId, signal }: SignalEnvelope): void {
        if (this.closing || connectionId !== this.connectionId) {
            return;
        }

        if (signal.kind === 'answer') {
            this.answered(signal.sdp);
        }

        if (signal.kind === 'candidate' && signal.candidate) {
            if (this.pendingCandidates) {
                this.pendingCandidates.push(signal);
            } else {
                void bestEffort('peer.addIceCandidate', this.peer.addIceCandidate(signal));
            }
        }

        if (signal.kind === 'close') {
            this.refused(signal.reason);
            this.close();
        }
    }

    /* Offers, waits for the channel and runs the handshake; rejects with what the daemon or ICE said. */
    async open(): Promise<{ ticket: string | null }> {
        const started = Date.now();
        const raw = this.peer.createDataChannel(DIRECT_CHANNEL_LABEL, { ordered: true });
        const channel = directChannel(fromWerift(raw));
        this.raw = raw;
        this.channel = channel;
        const answer = new Promise<string>((resolve, reject) => {
            this.answered = resolve;
            // A machine that refuses the offer says so at once, so a refused attempt does not wait out the timeout.
            this.refused = (reason) => reject(new CodedError(reason, `The machine closed the attempt: ${reason}`));
        });
        await this.peer.setLocalDescription(await this.peer.createOffer());
        await bestEffort(
            'waitFor',
            waitFor(() => this.peer.iceGatheringState === 'complete', ICE_GATHER_TIMEOUT_MS)
        );
        this.offerSdp = this.peer.localDescription!.sdp;
        const offer = this.options.access
            ? { kind: 'offer' as const, sdp: this.offerSdp, access: this.options.access }
            : { kind: 'offer' as const, sdp: this.offerSdp };
        this.options.signal({ connectionId: this.connectionId, signal: offer });

        const timeoutMs = this.options.timeoutMs ?? DIRECT_ATTEMPT_TIMEOUT_MS;
        const answerSdp = await withTimeout(answer, timeoutMs, 'The machine did not answer the offer');
        await this.peer.setRemoteDescription({ type: 'answer', sdp: answerSdp });

        for (const candidate of this.pendingCandidates ?? []) {
            void bestEffort('peer.addIceCandidate', this.peer.addIceCandidate(candidate));
        }

        this.pendingCandidates = null;
        const binding = channelBinding(this.offerSdp, answerSdp);
        // Listening before the channel opens, since the daemon speaks first the moment it does.
        const handshake = this.handshake(channel, binding);
        handshake.catch(() => undefined);

        await withTimeout(
            waitFor(() => raw.readyState === 'open', timeoutMs),
            timeoutMs,
            'The channel did not open'
        );
        this.timings.channelOpenMs = Date.now() - started;
        const verdict = await withTimeout(handshake, timeoutMs, 'The handshake did not finish');
        this.timings.authenticatedMs = Date.now() - started;
        if (this.options.ping) {
            this.liveness = new ChannelLiveness({
                ping: (id) => void this.send(directPingFrame(id)),
                dead: () => {
                    for (const listener of this.lostListeners) {
                        listener();
                    }
                    this.close();
                },
                ...this.options.ping
            });
            this.livenessTimer = setInterval(() => this.liveness?.tick(), DIRECT_PING_TICK_MS);
        }
        return verdict;
    }

    get isOpen(): boolean {
        return this.channel?.isOpen === true;
    }

    get compression(): DirectCompression | null {
        return this.channel?.compression ?? null;
    }

    send(frame: string): number {
        return this.channel?.send(frame) ?? 0;
    }

    onFrame(listener: (frame: string) => void): () => void {
        this.frameListeners.add(listener);
        return () => {
            this.frameListeners.delete(listener);
        };
    }

    /* The ping found nobody on the other end. */
    onLost(listener: () => void): void {
        this.lostListeners.add(listener);
    }

    /* What werift's ICE says about the path right now, to compare with what the ping noticed. */
    get iceState(): string {
        return this.peer.connectionState;
    }

    onClose(listener: () => void): void {
        this.channel?.onClose(listener);
    }

    request<T>(type: string, payload: unknown): Promise<T> {
        const id = `d${this.nextId++}`;
        const reply = new Promise<T>((resolve, reject) => {
            this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
        });
        if (this.send(JSON.stringify({ id, type, payload })) === 0) {
            this.pending.delete(id);
            return Promise.reject(new Error('The channel is not open'));
        }
        return reply;
    }

    /* Asks for a peer piece in binary; resolves with the binary frame or the JSON fallback from an older peer. */
    requestPiece(type: 'peer.bundleRead' | 'peer.artifactRead', payload: Record<string, unknown>): Promise<PeerPieceAnswer> {
        const id = `d${this.nextId++}`;
        const reply = new Promise<PeerPieceAnswer>((resolve, reject) => {
            this.pending.set(id, { resolve: (value) => resolve(value as PeerPieceAnswer), reject, peerPiece: true });
        });

        if (this.send(JSON.stringify({ id, type, payload: { ...payload, binary: true } })) === 0) {
            this.pending.delete(id);
            return Promise.reject(new Error('The channel is not open'));
        }

        return reply;
    }

    close(): void {
        if (this.closing) {
            return;
        }
        this.closing = true;
        if (this.livenessTimer !== null) {
            clearInterval(this.livenessTimer);
            this.livenessTimer = null;
        }
        const raw = this.raw;
        this.channel?.close(1000, 'done');
        for (const entry of this.pending.values()) {
            entry.reject(new Error('disconnected'));
        }
        this.pending.clear();
        /* werift's peer close stops DTLS without an alert and sends its SCTP abort after that, so the
           stream reset the channel close starts is the only word the daemon gets. Taking the peer down
           before the reset is answered races it, and a daemon that loses that race waits 30 s for ICE consent. */
        const released = raw === null || raw.readyState === 'closed' ? Promise.resolve() : waitFor(() => raw.readyState === 'closed', CLOSE_GRACE_MS);
        void released.catch(() => undefined).then(() => bestEffort('peer.close', this.peer.close()));
    }

    private handshake(channel: DirectChannel, binding: string): Promise<{ ticket: string | null }> {
        const { credential } = this.options;
        let negotiated: DirectCompression | null = null;
        return new Promise((resolve, reject) => {
            channel.onClose(() => reject(new Error('The channel closed during the handshake')));
            channel.receiveWith((raw) => {
                const frame = parseHandshakeFrame(parsedFrame(raw));
                if (frame === null) {
                    reject(new Error(`The machine sent something other than a handshake: ${raw.slice(0, 120)}`));
                    return;
                }
                if (frame.type === 'direct.challenge') {
                    if (credential.kind === 'none') {
                        channel.send(JSON.stringify({ id: 'unproven', type: 'endpoint.info', payload: {} }));
                        return;
                    }
                    if (frame.compression?.includes(DIRECT_STREAM_COMPRESSION) === true) {
                        negotiated = DIRECT_STREAM_COMPRESSION;
                    } else if (frame.compression?.includes(DIRECT_COMPRESSION) === true) {
                        negotiated = DIRECT_COMPRESSION;
                    } else {
                        negotiated = null;
                    }
                    void proofFor(credential, frame, binding).then(
                        (proof) => {
                            if (proof === null) {
                                reject(new Error('The other machine could not prove who it is'));
                                channel.close(1000, 'imposter');
                                return;
                            }
                            channel.send(JSON.stringify(negotiated !== null ? { ...proof, compression: negotiated } : proof));
                        },
                        (e: unknown) => reject(e instanceof Error ? e : new Error(String(e)))
                    );
                    return;
                }
                if (frame.type === 'direct.refused') {
                    // A machine older than the `code` field says only the words.
                    reject(new CodedError(frame.code ?? (frame.reason.includes('does not know this device') ? 'not-paired' : 'refused'), frame.reason));
                    return;
                }
                // Enable compression and install the application reader synchronously before the next message arrives.
                if (negotiated === DIRECT_STREAM_COMPRESSION) {
                    channel.deflate(DIRECT_STREAM_COMPRESSION);
                } else if (negotiated === DIRECT_COMPRESSION) {
                    channel.acceptDeflated();
                }
                channel.receiveWith((incoming) => this.receive(incoming), AUTHENTICATED_FRAME_CHARS);
                // Only from here on: a binary piece before the handshake ends is read as text and closes the channel.
                channel.receiveBinaryWith((piece) => this.receiveBinaryPiece(piece));
                resolve({ ticket: frame.ticket });
            }, UNAUTHENTICATED_FRAME_CHARS);
        });
    }

    private receive(raw: string): void {
        this.liveness?.heard();
        for (const listener of this.frameListeners) {
            listener(raw);
        }
        const frame = parsedFrame(raw) as { id?: string | null; ok?: boolean; result?: unknown; error?: { code: string; message: string } } | null;
        if (frame === null || typeof frame !== 'object' || typeof frame.id !== 'string' || frame.ok === undefined) {
            return;
        }
        const entry = this.pending.get(frame.id);
        if (!entry) {
            return;
        }
        this.pending.delete(frame.id);
        if (frame.ok) {
            entry.resolve(entry.peerPiece ? ({ kind: 'json', result: frame.result } satisfies PeerPieceAnswer) : frame.result);
        } else {
            entry.reject(new CodedError(frame.error?.code ?? 'internal', frame.error?.message ?? 'The machine gave no reason'));
        }
    }

    private receiveBinaryPiece(piece: Uint8Array): void {
        this.liveness?.heard();
        const result = this.binaryAssembler.push(piece, PEER_PIECE_REPLY_MAX_BYTES);

        if (result.kind === 'invalid') {
            this.close();
            return;
        }

        if (result.kind === 'frame') {
            this.receiveBinary(result.frame);
        }
    }

    private receiveBinary(frame: Uint8Array): void {
        const reply = decodePeerPieceReply(frame);

        if (reply === null) {
            this.close();
            return;
        }

        const entry = this.pending.get(reply.id);

        if (!entry?.peerPiece) {
            return;
        }

        this.pending.delete(reply.id);
        entry.resolve({ kind: 'binary', size: reply.result.size, offset: reply.result.offset, bytes: reply.bytes } satisfies PeerPieceAnswer);
    }
}

/* The answer to a challenge, or null when the machine that sent it is not the one this credential pinned. */
/* Null for a frame that is no JSON: a throw in a channel callback is uncaught, which ends the daemon. */
function parsedFrame(raw: string): unknown {
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

async function proofFor(
    credential: Exclude<DirectCredential, { kind: 'none' }>,
    frame: DirectChallengeFrame,
    binding: string
): Promise<DirectProofFrame | null> {
    if (credential.kind === 'secret') {
        return secretProofFrame(credential.secret, credential.daemonId, frame.challenge, binding);
    }
    const pinned = { publicKey: credential.daemonPublicKey, daemonId: credential.daemonId };
    if (!(await daemonProvedItself(pinned, frame, binding, verifySignature))) {
        return null;
    }
    const signer =
        credential.kind === 'key' ? { publicKey: credential.publicKey, sign: (message: string) => signMessage(credential.privateKey, message) } : credential;
    return keyProofFrame(signer, credential.daemonId, frame.challenge, binding);
}

async function waitFor(ready: () => boolean, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!ready()) {
        if (Date.now() > deadline) {
            throw new Error('Timed out');
        }
        await wait(10);
    }
}
