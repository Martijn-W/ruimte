import { Button } from '@ruimte/extension/ui';
import { useState } from 'react';
import { exportPdf, type ExportChoice } from './export';

export interface ExportParams {
    path: string;
    nodes: { id: string }[];
}

function Choice<Value extends string>({
    label,
    value,
    options,
    onChange
}: {
    label: string;
    value: Value;
    options: { value: Value; title: string }[];
    onChange(next: Value): void;
}) {
    return (
        <fieldset style={{ display: 'flex', gap: 12, border: 0, padding: 0, margin: 0 }}>
            <legend style={{ marginBottom: 4 }}>{label}</legend>
            {options.map((option) => (
                <label key={option.value} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    <input type="radio" checked={value === option.value} onChange={() => onChange(option.value)} />
                    {option.title}
                </label>
            ))}
        </fieldset>
    );
}

/* A4 portrait or landscape, light or dark, then out through the save dialog or into a file next to the markdown file. */
export default function ExportDialog({ params, close }: { params: ExportParams; close(): void }) {
    const [choice, setChoice] = useState<ExportChoice>({ orientation: 'portrait', theme: 'light' });
    const [working, setWorking] = useState(false);
    const [problem, setProblem] = useState<string | null>(null);

    const run = async (to: 'dialog' | 'beside') => {
        setWorking(true);
        setProblem(null);

        const outcome = await exportPdf(params.path, choice, to, params.nodes);

        setWorking(false);

        // A cancelled save dialog is the person's own choice: the dialog stays, and says nothing.
        if (outcome.kind === 'failed') {
            setProblem(outcome.message);
        } else if (outcome.kind === 'saved') {
            close();
        }
    };

    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <Choice
                label="Page (A4)"
                value={choice.orientation}
                options={[
                    { value: 'portrait', title: 'Portrait' },
                    { value: 'landscape', title: 'Landscape' }
                ]}
                onChange={(orientation) => setChoice({ ...choice, orientation })}
            />
            <Choice
                label="Theme"
                value={choice.theme}
                options={[
                    { value: 'light', title: 'Light' },
                    { value: 'dark', title: 'Dark' }
                ]}
                onChange={(theme) => setChoice({ ...choice, theme })}
            />
            {problem !== null && <p role="alert">The PDF could not be made: {problem}</p>}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <Button variant="secondary" disabled={working} onClick={() => void run('beside')}>
                    Save PDF next to the file
                </Button>
                <Button disabled={working} onClick={() => void run('dialog')}>
                    Export to PDF…
                </Button>
            </div>
        </div>
    );
}
