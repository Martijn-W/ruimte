import { ToolRefusal } from '@adecore/agents/context';
import { z } from 'zod';
import { defineTool, type Tool } from './tool.ts';

export interface ChatStopPorts {
    /* The project a chat stands in, on a canvas, as a view or hidden; null for none this machine knows. */
    projectOf(chatId: string): string | null;
    /* Whether the chat is in a turn now. */
    inTurn(chatId: string): boolean;
    /* Stops that turn as the Stop button does, with the CLI's own interrupt and never a signal to its process. */
    stop(chatId: string): void;
}

/*
 * A client elsewhere may always stop the turn of a chat in a project its credential reaches, at every tier and
 * without a box of its own, by Bas's choice (December 15, 2026). What the turn wrote stays, and so does the process.
 */
export function chatStopTool(ports: ChatStopPorts): Tool {
    return defineTool('chat', {
        name: 'chat_stop',
        description: 'Stops the turn an AI Chat in this project is in, as its Stop button does. What the turn wrote so far stays.',
        input: z.object({
            chat: z.string({ error: 'chat_stop needs chat, the id of a chat; node_list and view_list name them' }).min(1, 'chat_stop needs chat')
        }),
        async run(input, call) {
            if (call.external === undefined || call.reached === undefined) {
                throw new ToolRefusal('not-external', 'This tool is for a client elsewhere');
            }

            if (ports.projectOf(input.chat) !== call.reached.projectId) {
                throw new ToolRefusal('unknown-chat', `${input.chat} is no chat of this project; node_list and view_list name them`);
            }

            if (!ports.inTurn(input.chat)) {
                return ['note\tThis chat is in no turn, so there was nothing to stop'];
            }

            ports.stop(input.chat);

            return ['stopped\tThe turn stops; what it wrote so far stays'];
        }
    });
}
