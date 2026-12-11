import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { generateKeyPairSync, verify } from 'node:crypto';
import {
    accessRequestMessage,
    accessStatementMessage,
    accessStatementV2Message,
    machineRegistrationMessage,
    randomToken,
    type AccessStatement,
    type RegisterMachinePayload
} from '@ruimte/pulsar';
import type { Env } from './env.ts';
import { listMachines, registerMachine, storeMachine } from './machines.ts';
import { issueStatement } from './statements.ts';
import { errorCode, newPair, signIn as signInAs, signWith, type Pair } from './test/accounts.ts';
import { fakeRateLimits } from './test/rate-limits.ts';
import { d1, migratedDatabase } from './test/sqlite-d1.ts';

const statementKey = generateKeyPairSync('ed25519');
const NOW = Date.UTC(2026, 9, 1);
const statementPublicKey = statementKey.publicKey;

let sqlite: Database;
let env: Env;

function signIn(accountId: string): Promise<string> {
    return signInAs(sqlite, env, accountId, NOW);
}

function post(token: string, body: unknown): Request {
    return new Request('https://pulsar.test/v1', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'cf-connecting-ip': '192.0.2.1' },
        body: JSON.stringify(body)
    });
}

// What a daemon signs for one account: `endpoint.signRegistration`, or any account a daemon from before this fix was asked for.
function registration(machine: Pair, machineId: string, accountId: string): RegisterMachinePayload {
    const issuedAt = NOW;
    return {
        id: machineId,
        name: 'Studio',
        icon: null,
        brokerUrl: 'wss://broker.ruimte.test',
        publicKey: machine.publicKey,
        issuedAt,
        signature: signWith(machine, machineRegistrationMessage(accountId, machineId, machine.publicKey, 'Studio', issuedAt))
    };
}

async function askStatement(token: string, machineId: string): Promise<{ status: number; statement: AccessStatement; client: Pair }> {
    const client = newPair();
    const nonce = randomToken(18);
    const response = await issueStatement(
        post(token, {
            machineId,
            clientPublicKey: client.publicKey,
            nonce,
            signature: signWith(client, accessRequestMessage(machineId, client.publicKey, nonce))
        }),
        env
    );
    return { status: response.status, statement: (await response.json()) as AccessStatement, client };
}

function signedByAddressBook(message: string, signature: string | undefined): boolean {
    return signature !== undefined && verify(null, Buffer.from(message), statementPublicKey, Buffer.from(signature, 'base64url'));
}

beforeEach(() => {
    setSystemTime(NOW);
    sqlite = migratedDatabase();
    env = {
        DB: d1(sqlite),
        PUBLIC_ORIGIN: 'https://pulsar.test',
        STATEMENT_PRIVATE_KEY: statementKey.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
        ...fakeRateLimits()
    };
});

afterEach(() => {
    setSystemTime();
});

describe('a machine id on two accounts', () => {
    test('an account that lists a machine id under a key of its own gets a statement naming that key, which the machine can tell from its own', async () => {
        const victim = await signIn('victim');
        const attacker = await signIn('attacker');
        const machine = newPair();
        expect((await registerMachine(post(victim, registration(machine, 'studio', 'victim')), env)).status).toBe(200);

        // The id is no secret: every paired client knows it, and so does anyone who asks the machine for a challenge.
        const squatter = newPair();
        expect((await registerMachine(post(attacker, registration(squatter, 'studio', 'attacker')), env)).status).toBe(200);

        const { status, statement, client } = await askStatement(attacker, 'studio');
        expect(status).toBe(200);
        expect(statement).toMatchObject({
            machineId: 'studio',
            clientPublicKey: client.publicKey,
            machinePublicKey: squatter.publicKey,
            accountId: 'attacker'
        });
        expect(statement.machinePublicKey).not.toBe(machine.publicKey);
        const v2 = accessStatementV2Message(
            'studio',
            squatter.publicKey,
            'attacker',
            client.publicKey,
            statement.nonce,
            statement.issuedAt,
            statement.expiresAt
        );
        expect(signedByAddressBook(v2, statement.accountSignature)).toBe(true);
    });

    test('the account a machine signed for gets both signatures, the v1 one for a daemon from before v2', async () => {
        const owner = await signIn('owner');
        const machine = newPair();
        expect((await registerMachine(post(owner, registration(machine, 'studio', 'owner')), env)).status).toBe(200);

        const { status, statement, client } = await askStatement(owner, 'studio');
        expect(status).toBe(200);
        expect(statement).toMatchObject({ machinePublicKey: machine.publicKey, accountId: 'owner' });
        const { nonce, issuedAt, expiresAt } = statement;
        expect(signedByAddressBook(accessStatementMessage('studio', client.publicKey, nonce, issuedAt, expiresAt), statement.signature)).toBe(true);
        expect(
            signedByAddressBook(
                accessStatementV2Message('studio', machine.publicKey, 'owner', client.publicKey, nonce, issuedAt, expiresAt),
                statement.accountSignature
            )
        ).toBe(true);
        // Neither signature passes for the other's bytes.
        expect(
            signedByAddressBook(
                accessStatementV2Message('studio', machine.publicKey, 'owner', client.publicKey, nonce, issuedAt, expiresAt),
                statement.signature
            )
        ).toBe(false);
    });
});

describe('machine storage', () => {
    test('a manual registration after an automatic refusal cannot change its reason', async () => {
        await signIn('owner');
        const signed = { id: 'studio', name: 'Studio', icon: null, brokerUrl: null, publicKey: newPair().publicKey };
        sqlite.query('INSERT INTO removed_machine (account_id, machine_id, removed_at) VALUES (?, ?, ?)').run('owner', signed.id, NOW);
        const automatic = d1(sqlite);
        automatic.batch = async <T>(statements: Parameters<typeof automatic.batch>[0]) => {
            const result = await env.DB.batch<T>(statements);
            expect('machine' in (await storeMachine(env.DB, 'owner', signed, true, NOW))).toBe(true);
            return result;
        };

        const result = await storeMachine(automatic, 'owner', signed, false, NOW);
        expect('response' in result && (await errorCode(result.response))).toBe('removed');
        expect(sqlite.query('SELECT id FROM machine').all()).toEqual([{ id: signed.id }]);
    });

    test('an automatic registration cannot undo a removal already committed when the write starts', async () => {
        await signIn('owner');
        const signed = { id: 'studio', name: 'Studio', icon: null, brokerUrl: null, publicKey: newPair().publicKey };
        sqlite.query('INSERT INTO removed_machine (account_id, machine_id, removed_at) VALUES (?, ?, ?)').run('owner', signed.id, NOW);
        const result = await storeMachine(env.DB, 'owner', signed, false, NOW);

        expect('response' in result && (await errorCode(result.response))).toBe('removed');
        expect(sqlite.query('SELECT id FROM machine').all()).toEqual([]);
        expect('machine' in (await storeMachine(env.DB, 'owner', signed, true, NOW))).toBe(true);
        expect(sqlite.query('SELECT machine_id FROM removed_machine').all()).toEqual([]);
    });

    test('a malformed stored icon leaves the machine on the list', async () => {
        const token = await signIn('owner');
        const machine = newPair();
        await registerMachine(post(token, registration(machine, 'studio', 'owner')), env);
        sqlite.query('UPDATE machine SET icon = ?').run('{');
        const response = await listMachines(post(token, {}), env);

        expect(await response.json()).toMatchObject({ machines: [{ id: 'studio', icon: null }] });
    });
});

describe('a machine key on another account', () => {
    test('a registration the machine signed for a second account is refused, under its own id and under another', async () => {
        const owner = await signIn('owner');
        const colleague = await signIn('colleague');
        const machine = newPair();
        expect((await registerMachine(post(owner, registration(machine, 'studio', 'owner')), env)).status).toBe(200);

        for (const machineId of ['studio', 'studio-again']) {
            const refused = await registerMachine(post(colleague, registration(machine, machineId, 'colleague')), env);
            expect(refused.status).toBe(409);
            expect(await errorCode(refused)).toBe('machine-on-other-account');
        }
        expect(sqlite.query('SELECT account_id FROM machine').all()).toEqual([{ account_id: 'owner' }]);
        expect((await registerMachine(post(owner, registration(machine, 'studio', 'owner')), env)).status).toBe(200);
    });

    test('a machine both accounts listed before this stays on both, and either can still update its row', async () => {
        const owner = await signIn('owner');
        const colleague = await signIn('colleague');
        const machine = newPair();
        for (const accountId of ['owner', 'colleague']) {
            sqlite
                .query('INSERT INTO machine (account_id, id, name, public_key, created_at) VALUES (?, ?, ?, ?, ?)')
                .run(accountId, 'studio', 'Studio', machine.publicKey, NOW);
        }
        expect((await registerMachine(post(owner, registration(machine, 'studio', 'owner')), env)).status).toBe(200);
        expect((await registerMachine(post(colleague, registration(machine, 'studio', 'colleague')), env)).status).toBe(200);
        expect(sqlite.query('SELECT account_id FROM machine ORDER BY account_id').all()).toEqual([{ account_id: 'colleague' }, { account_id: 'owner' }]);
    });

    test('two accounts registering one machine at once leave it on one of them', async () => {
        await signIn('owner');
        await signIn('colleague');
        const signed = { id: 'studio', name: 'Studio', icon: null, brokerUrl: null, publicKey: newPair().publicKey };
        const outcomes = await Promise.all([storeMachine(env.DB, 'owner', signed, true, NOW), storeMachine(env.DB, 'colleague', signed, true, NOW)]);
        expect(outcomes.filter((outcome) => 'machine' in outcome)).toHaveLength(1);
        expect(sqlite.query('SELECT COUNT(*) AS count FROM machine WHERE public_key = ?').get(signed.publicKey)).toEqual({ count: 1 });
    });

    test('a refused registration leaves a removal standing', async () => {
        await signIn('owner');
        await signIn('colleague');
        const signed = { id: 'studio', name: 'Studio', icon: null, brokerUrl: null, publicKey: newPair().publicKey };
        expect('machine' in (await storeMachine(env.DB, 'owner', signed, true, NOW))).toBe(true);
        sqlite.query('INSERT INTO removed_machine (account_id, machine_id, removed_at) VALUES (?, ?, ?)').run('colleague', 'studio', NOW);
        expect('response' in (await storeMachine(env.DB, 'colleague', signed, true, NOW))).toBe(true);
        expect(sqlite.query("SELECT COUNT(*) AS count FROM removed_machine WHERE account_id = 'colleague'").get()).toEqual({ count: 1 });

        sqlite.query("DELETE FROM machine WHERE account_id = 'owner'").run();
        expect('machine' in (await storeMachine(env.DB, 'colleague', signed, true, NOW))).toBe(true);
        expect(sqlite.query("SELECT COUNT(*) AS count FROM removed_machine WHERE account_id = 'colleague'").get()).toEqual({ count: 0 });
    });
});
