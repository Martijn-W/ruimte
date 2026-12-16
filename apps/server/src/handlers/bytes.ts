import type { Area } from '../area.ts';
import { pieceReply } from '../bytes/piece-reply.ts';
import { readBytes, type ByteSources } from '../bytes/read-bytes.ts';
import type { MachineHome } from '../disk/machine-home.ts';
import type { Dispatcher } from '../dispatcher.ts';

export interface BytesDeps {
    sources: ByteSources;
    machineHome: Pick<MachineHome, 'refuse'>;
}

export function bytesArea(deps: BytesDeps): Area {
    return { name: 'bytes', handlers: (dispatcher) => registerRequests(dispatcher, deps) };
}

function registerRequests(dispatcher: Dispatcher, { sources, machineHome }: BytesDeps): void {
    dispatcher.register('bytes.read', async (payload, client) => {
        if (payload.resource.kind === 'file') {
            await machineHome.refuse(payload.resource.path);
        }

        const { bytes, ...header } = await readBytes(sources, payload, client.id);

        return pieceReply(payload, client, header, bytes);
    });
}
