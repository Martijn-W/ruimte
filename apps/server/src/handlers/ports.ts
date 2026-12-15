import { CodedError } from '@adecore/agents';
import { PORT_CHUNK_BYTES } from '@ruimte/contracts';
import type { Area } from '../area.ts';
import type { PortStreams } from '../ports/port-streams.ts';

interface PortsDeps {
    streams: PortStreams;
}

/*
 * The machine's local servers, for the person's own devices. Any client of the account opens streams while the
 * machine's `devicesOpenLocalServers` switch is on. None of these is on a peer's list, so another machine gets
 * nothing here. The streams a client opened end with its channel.
 */
export function portsArea({ streams }: PortsDeps): Area {
    return {
        name: 'port',
        holders: [{ detachAll: (clientId) => streams.channelClosed(clientId) }],
        handlers: (dispatcher) => {
            dispatcher.register('port.open', ({ streamId, port, host }, client) => streams.open(client, streamId, port, host ?? '127.0.0.1'));
            dispatcher.register('port.write', ({ streamId, offset, data }, client) => {
                const bytes = new Uint8Array(Buffer.from(data, 'base64'));

                if (bytes.byteLength === 0 || bytes.byteLength > PORT_CHUNK_BYTES) {
                    throw new CodedError('bad-request', 'A write carries between one byte and one chunk');
                }

                return streams.write(client, streamId, offset, bytes);
            });
            dispatcher.register('port.credit', ({ streamId, offset }, client) => {
                streams.credit(client, streamId, offset);

                return {};
            });
            dispatcher.register('port.close', ({ streamId, half }, client) => {
                streams.close(client, streamId, half);

                return {};
            });
        }
    };
}
