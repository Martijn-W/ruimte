/*
 * Whether a build reports anything: only a release stamped with `RUIMTE_TELEMETRY`, and never while the person set
 * `DO_NOT_TRACK` (consoledonottrack.com), which wins over every switch of Ruimte's own.
 */
export function reportsIn(released: boolean, env: Readonly<Record<string, string | undefined>>): boolean {
    return released && env.RUIMTE_TELEMETRY === '1' && !doNotTrack(env);
}

/* Any value but empty, `0` or `false` asks for no tracking. */
export function doNotTrack(env: Readonly<Record<string, string | undefined>>): boolean {
    const value = env.DO_NOT_TRACK?.trim().toLowerCase();

    return value !== undefined && value !== '' && value !== '0' && value !== 'false';
}
