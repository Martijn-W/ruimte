import { describe, expect, test } from 'bun:test';
import type { ChatItem } from '@ruimte/contracts';
import { HANDOFF_CEILING_BYTES, HANDOFF_FLOOR_BYTES, handoffBudget, handoffText, type HandoffMeta } from './handoff.ts';

const meta: HandoffMeta = {
    fromName: 'Claude Code',
    originalId: 'chat-lead',
    originalTitle: 'Lexer',
    where: 'node',
    turnNumber: 6,
    totalTurns: 6,
    at: Date.UTC(2026, 8, 16, 14, 2),
    cwd: '/work/lexer',
    worktree: null
};

function sixTurns(size: number): ChatItem[] {
    return Array.from({ length: 6 }, (_, index): ChatItem[] => {
        const turnId = `turn-${index + 1}`;
        return [
            { id: turnId, kind: 'turn', createdAt: index, turnId, state: 'done', endedAt: index, costUsd: 0 },
            { id: `user-${index + 1}`, kind: 'user', createdAt: index, turnId, text: `question ${index + 1}` },
            { id: `answer-${index + 1}`, kind: 'assistant', createdAt: index, turnId, text: `answer ${index + 1} ${'x'.repeat(size)}`, streaming: false }
        ];
    }).flat();
}

describe('handoffText', () => {
    test('a short conversation goes along whole, under a header that says where it came from and how to read it', () => {
        const { text, turns, all } = handoffText(sixTurns(10), meta);
        expect([turns, all]).toEqual([6, true]);
        expect(text).toStartWith(
            'Ruimte: you take over a conversation that ran with Claude Code in node chat-lead ("Lexer") on this machine, forked after its turn 6 of 6 on 2026-09-16 14:02 UTC.'
        );
        expect(text).toContain('context_read on chat-lead');
        expect(text).toContain('What follows is all of it, as text.');
        expect(text.indexOf('question 1')).toBeLessThan(text.indexOf('question 6'));
        expect(text).toEndWith("Continue from here. The person's next message follows.");
    });

    test('a long one keeps only its last whole turns within the budget, and always the last', () => {
        const long = handoffText(sixTurns(4000), meta);
        expect(long.turns).toBe(3);
        expect(long.all).toBe(false);
        expect(long.text).toContain('What follows is its last 3 turns, as text.');
        expect(long.text).not.toContain('question 3');
        expect(long.text).toContain('question 4');
        const tiny = handoffText(sixTurns(4000), meta, 1);
        expect(tiny.turns).toBe(1);
        expect(tiny.text).toContain('question 6');
        expect(tiny.text).toContain('its last turn, as text');
    });

    test('a worktree is named with where its files start, and the text has no long dashes', () => {
        const { text } = handoffText(sixTurns(10), { ...meta, where: 'view', worktree: { branch: 'lexer-fork', afterTurn: true } });
        expect(text).toContain('in view chat-lead');
        expect(text).toContain('Folder: /work/lexer (a git worktree on branch lexer-fork, with the files as they were after that turn).');
        expect(text).not.toMatch(/[–—]/);
    });

    test('a conversation from another machine names it and says nothing about reading the original', () => {
        const { text } = handoffText(sixTurns(10), { ...meta, cwd: '/Users/b/lexer', remote: { machine: 'Studio' } });
        expect(text).toStartWith(
            'Ruimte: you take over a conversation that ran with Claude Code on another machine (Studio), in node "Lexer", forked after its turn 6 of 6'
        );
        expect(text).toContain('Folder: /Users/b/lexer, a checkout of the same project on this machine.');
        expect(text).not.toContain('ruimte-context');
        expect(text).toContain('What follows is all of it, as text.');
        expect(text).toEndWith("Continue from here. The person's next message follows.");
    });
});

describe('handoffBudget', () => {
    test.each([
        [null, HANDOFF_FLOOR_BYTES],
        [Number.NaN, HANDOFF_FLOOR_BYTES],
        [32_000, HANDOFF_FLOOR_BYTES],
        [200_000, 20_000],
        [1_000_000, HANDOFF_CEILING_BYTES]
    ])('a window of %p tokens hands over %p bytes, a share of it between the floor and the ceiling', (window, budget) => {
        expect(handoffBudget(window)).toBe(budget);
    });

    test('a conversation too long for the floor goes along whole under a large window', () => {
        expect(handoffText(sixTurns(4000), meta, handoffBudget(null)).turns).toBe(3);
        expect(handoffText(sixTurns(4000), meta, handoffBudget(1_000_000))).toMatchObject({ turns: 6, all: true });
    });
});
