import { afterEach, describe, expect, test } from 'bun:test';
import { useChats, type ChatThreadItem } from '@adecore/agents-react/state';
import { act } from 'react';
import { useHeldChat } from '@/attention/held-chat';
import { chatInfoOf } from '../../testing/chat-info';
import { mount, type Mounted } from '../../testing/dom';

const KEY = 'machine:asking';

const QUESTION: ChatThreadItem = {
    id: 'q1',
    kind: 'question',
    createdAt: 1,
    turnId: 't1',
    requestId: 'r1',
    questions: [{ id: 'q', question: 'Which branch?', header: 'Branch', choices: [], multiSelect: false }],
    answers: null,
    state: 'pending'
};

const REPLY: ChatThreadItem = { id: 'a1', kind: 'assistant', createdAt: 2, turnId: 't1', text: 'Looking', streaming: true };

let page: Mounted | null = null;

afterEach(async () => {
    await page?.unmount();
    page = null;
    useChats.setState({ byKey: {}, statusByKey: {} });
});

describe('the chat a Needs you card holds', () => {
    test('is drawn again for a new request, never for a streamed word', async () => {
        useChats.getState().reset(KEY, chatInfoOf('asking', { status: 'needs-you' }), [QUESTION, REPLY]);
        let renders = 0;

        function Probe() {
            useHeldChat(KEY);
            renders += 1;

            return null;
        }

        page = mount();
        await page.render(<Probe />);
        const afterMount = renders;

        await act(async () => {
            for (let i = 0; i < 20; i++) {
                useChats.getState().apply(KEY, { type: 'delta', itemId: 'a1', text: ' more' });
            }
        });

        expect(renders).toBe(afterMount);
        expect(useChats.getState().byKey[KEY]?.items.a1).toMatchObject({ text: `Looking${' more'.repeat(20)}` });

        await act(async () => {
            useChats.getState().apply(KEY, { type: 'item', item: { ...QUESTION, id: 'q2', requestId: 'r2' } });
        });

        expect(renders).toBe(afterMount + 1);
    });
});
