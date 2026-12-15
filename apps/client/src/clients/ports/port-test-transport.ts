import type { EventType, RequestType } from '@ruimte/contracts';
import type { PortTransport } from './stream-client';

type Handler = (payload: never) => void;
type Responder = (payload: never) => unknown;

interface Asked {
    type: string;
    payload: Record<string, unknown>;
    resolve(value: unknown): void;
    reject(error: Error): void;
}

/* A machine link a test answers by hand: each request waits in `asked` until it is settled, or `reply` answers it at once. */
export class FakePortTransport {
    readonly asked: Asked[] = [];
    private readonly handlers = new Map<string, Set<Handler>>();
    private readonly responders = new Map<string, Responder>();

    readonly transport: PortTransport = {
        request: ((type: string, payload: Record<string, unknown>) => {
            const responder = this.responders.get(type);

            if (responder !== undefined) {
                this.asked.push({ type, payload, resolve: () => undefined, reject: () => undefined });

                return Promise.resolve(responder(payload as never));
            }

            return new Promise((resolve, reject) => {
                this.asked.push({ type, payload, resolve, reject });
            });
        }) as PortTransport['request'],
        on: ((event: string, handler: Handler) => {
            const set = this.handlers.get(event) ?? new Set<Handler>();

            set.add(handler);
            this.handlers.set(event, set);

            return () => set.delete(handler);
        }) as PortTransport['on']
    };

    reply(type: RequestType, responder: Responder): void {
        this.responders.set(type, responder);
    }

    emit(event: EventType, payload: unknown): void {
        for (const handler of this.handlers.get(event) ?? []) {
            handler(payload as never);
        }
    }

    of(type: RequestType): Array<Record<string, unknown>> {
        return this.asked.filter((request) => request.type === type).map((request) => request.payload);
    }

    first(type: RequestType): Asked {
        const found = this.asked.find((request) => request.type === type);

        if (found === undefined) {
            throw new Error(`Nothing asked ${type}`);
        }

        return found;
    }

    get listening(): number {
        return [...this.handlers.values()].reduce((sum, set) => sum + set.size, 0);
    }
}
