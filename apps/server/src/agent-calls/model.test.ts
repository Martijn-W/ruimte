import { expect, spyOn, test } from 'bun:test';
import { createClaudeProvider } from '@adecore/agents/providers';
import { modelLines } from './model.ts';

test('model lines use one catalog snapshot for the model names and their effort choices', () => {
    const provider = createClaudeProvider();

    const list = spyOn(provider.catalog, 'list').mockReturnValue([
        {
            slug: 'first',
            name: 'First',
            legacy: false,
            isDefault: true,
            options: [{ id: 'effort', label: 'Effort', type: 'select', choices: [{ id: 'low', label: 'Low' }], defaultChoice: 'low' }]
        },
        { slug: 'second', name: 'Second', legacy: false, isDefault: false, options: [] }
    ]);

    try {
        expect(modelLines(provider)).toEqual(['model\tclaude\tfirst\tFirst\teffort low, default low', 'model\tclaude\tsecond\tSecond']);
        expect(list).toHaveBeenCalledTimes(1);
    } finally {
        list.mockRestore();
    }
});
