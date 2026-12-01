import { createCipheriv, pbkdf2Sync, randomBytes, scryptSync } from 'node:crypto';
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { concat, keccak256, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, describe, expect, it } from 'vitest';
import type { KeySource } from '../../apps/agent/src/config.js';
import { assertSignerMatches, decryptKeystoreV3, loadAccount } from '../../apps/agent/src/keys.js';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const BOM = String.fromCharCode(0xfeff);

// Web3 Secret Storage Definition test vectors: password "testpassword".
const VECTOR_KEY = '0x7a28b5ba57c53603b0b07b56bba752f7784bf506fa95edc395f5cf6c7514fe9d';
const VECTOR_ADDRESS = '0x008AeEda4D805471dF9b2A5B0f38A0C3bCBA786b'; // cross-checked with `cast wallet address --private-key`
const PBKDF2_VECTOR = {
  crypto: {
    cipher: 'aes-128-ctr',
    cipherparams: { iv: '6087dab2f9fdbbfaddc31a909735c1e6' },
    ciphertext: '5318b4d5bcd28de64ee5559e671353e16f075ecae9f99c7a79a38af5f869aa46',
    kdf: 'pbkdf2',
    kdfparams: { c: 262144, dklen: 32, prf: 'hmac-sha256', salt: 'ae3cd4e7013836a3df6bd7241b12db061dbe2c6785853cce422d148a624ce0bd' },
    mac: '517ead924a9d0dc3124507e3393d175ce3ff7c1e96529c6c555ce9e51205e9b2',
  },
  id: '3198bc9c-6672-5ab3-d995-4942343ae5b6',
  version: 3,
};
const SCRYPT_VECTOR = {
  crypto: {
    cipher: 'aes-128-ctr',
    cipherparams: { iv: '83dbcc02d8ccb40e466191a123791e0e' },
    ciphertext: 'd172bf743a674da9cdad04534d56926ef8358534d458fffccd4e6ad2fbde479c',
    kdf: 'scrypt',
    kdfparams: { dklen: 32, n: 262144, p: 8, r: 1, salt: 'ab0c7876052600dd703518d6fc3fe8984592145b591fc8fb5c6d43190334ba19' },
    mac: '2103ac29920d71da29f15d75b4a16dbe95cfd7ff8faea1056c33131d846e3097',
  },
  id: '3198bc9c-6672-5ab3-d995-4942343ae5b6',
  version: 3,
};

// A throwaway key written by `cast wallet new` (Foundry 1.9.0, scrypt n=8192 r=8 p=1). Test use only; it holds nothing.
const FOUNDRY_FIXTURE = join(REPO, 'tests', 'fixtures', 'test-only-throwaway.keystore.json');
const FOUNDRY_PASSWORD = 'basis-test-only-password';
const FOUNDRY_ADDRESS = '0xCdEA071855Bc5B1497B4716bB2911110e22E0C0A'; // `cast wallet address --keystore <fixture>`
const foundryJson = () => JSON.parse(readFileSync(FOUNDRY_FIXTURE, 'utf8')) as typeof SCRYPT_VECTOR;

/** Independent encryptor for the edge cases (spec algorithm written out with node:crypto). */
type TestKdf = { kind: 'scrypt'; n: number; r: number; p: number } | { kind: 'pbkdf2'; c: number };
function encryptForTest(key: Hex, password: string, kdf: TestKdf) {
  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const dk =
    kdf.kind === 'scrypt'
      ? scryptSync(password, salt, 32, { N: kdf.n, r: kdf.r, p: kdf.p, maxmem: 2 ** 30 })
      : pbkdf2Sync(password, salt, kdf.c, 32, 'sha256');
  const cipher = createCipheriv('aes-128-ctr', dk.subarray(0, 16), iv);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(key.slice(2), 'hex')), cipher.final()]);
  const kdfparams =
    kdf.kind === 'scrypt'
      ? { dklen: 32, n: kdf.n, r: kdf.r, p: kdf.p, salt: salt.toString('hex') }
      : { c: kdf.c, dklen: 32, prf: 'hmac-sha256', salt: salt.toString('hex') };
  return {
    crypto: {
      cipher: 'aes-128-ctr',
      cipherparams: { iv: iv.toString('hex') },
      ciphertext: ciphertext.toString('hex'),
      kdf: kdf.kind,
      kdfparams,
      mac: keccak256(concat([dk.subarray(16, 32), ciphertext])).slice(2),
    },
    id: '00000000-0000-4000-8000-000000000000',
    version: 3,
  };
}
const FAST: TestKdf = { kind: 'pbkdf2', c: 1_000 };

const tmp = mkdtempSync(join(tmpdir(), 'basis-keys-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let files = 0;
const tmpFile = (content: string, name = `key-${++files}`) => {
  const p = join(tmp, name);
  writeFileSync(p, content);
  return p;
};

const errorOf = async (fn: () => unknown): Promise<Error> => {
  try {
    await fn();
  } catch (err) {
    return err as Error;
  }
  throw Error('expected an error');
};

describe('decryptKeystoreV3', () => {
  it('opens the published pbkdf2 test vector', () => {
    expect(decryptKeystoreV3(PBKDF2_VECTOR, 'testpassword')).toBe(VECTOR_KEY);
    expect(privateKeyToAccount(VECTOR_KEY).address).toBe(VECTOR_ADDRESS);
  });

  it('refuses the published scrypt vector: its r=1, N=2^18 breaks RFC 7914 (N < 2^(16r)), which OpenSSL enforces', () => {
    expect(() => decryptKeystoreV3(SCRYPT_VECTOR, 'testpassword')).toThrow(/^KEYSTORE_UNSUPPORTED$/);
  });

  it('opens a keystore written by Foundry (scrypt)', () => {
    expect(privateKeyToAccount(decryptKeystoreV3(foundryJson(), FOUNDRY_PASSWORD)).address).toBe(FOUNDRY_ADDRESS);
  });

  it('opens scrypt parameters that need more than the default 32 MiB maxmem (n=2^17, r=8: 128 MiB)', () => {
    const key = generatePrivateKey();
    expect(decryptKeystoreV3(encryptForTest(key, 'pw', { kind: 'scrypt', n: 2 ** 17, r: 8, p: 1 }), 'pw')).toBe(key);
  });

  it('accepts the legacy "Crypto" key and 0x-prefixed hex', () => {
    const { crypto, ...rest } = encryptForTest(VECTOR_KEY, 'pw', FAST);
    expect(decryptKeystoreV3({ ...rest, Crypto: crypto }, 'pw')).toBe(VECTOR_KEY);
    expect(decryptKeystoreV3({ ...rest, crypto: { ...crypto, ciphertext: `0x${crypto.ciphertext}`, mac: `0x${crypto.mac}` } }, 'pw')).toBe(VECTOR_KEY);
  });

  it('a wrong password fails the MAC check: KEYSTORE_BAD_PASSWORD', () => {
    expect(() => decryptKeystoreV3(PBKDF2_VECTOR, 'testpassworD')).toThrow(/^KEYSTORE_BAD_PASSWORD$/);
    expect(() => decryptKeystoreV3(foundryJson(), `${FOUNDRY_PASSWORD} `)).toThrow(/^KEYSTORE_BAD_PASSWORD$/);
    expect(() => decryptKeystoreV3(foundryJson(), '')).toThrow(/^KEYSTORE_BAD_PASSWORD$/);
  });

  it('a tampered ciphertext or MAC fails the MAC check before anything is decrypted', () => {
    const ks = encryptForTest(VECTOR_KEY, 'pw', FAST);
    const flip = (hex: string) => `${hex.slice(0, -1)}${hex.endsWith('0') ? '1' : '0'}`;
    expect(() => decryptKeystoreV3({ ...ks, crypto: { ...ks.crypto, ciphertext: flip(ks.crypto.ciphertext) } }, 'pw')).toThrow(/^KEYSTORE_BAD_PASSWORD$/);
    expect(() => decryptKeystoreV3({ ...ks, crypto: { ...ks.crypto, mac: flip(ks.crypto.mac) } }, 'pw')).toThrow(/^KEYSTORE_BAD_PASSWORD$/);
  });

  it('refuses what it cannot or will not open: KEYSTORE_UNSUPPORTED', () => {
    const ks = encryptForTest(VECTOR_KEY, 'pw', FAST);
    const withCrypto = (patch: object) => ({ ...ks, crypto: { ...ks.crypto, ...patch } });
    const withParams = (patch: object) => withCrypto({ kdfparams: { ...ks.crypto.kdfparams, ...patch } });
    const scryptParams = (n: number, r: number, p = 1) => withCrypto({ kdf: 'scrypt', kdfparams: { dklen: 32, n, r, p, salt: 'ab'.repeat(32) } });
    const cases: unknown[] = [
      null,
      'not a keystore',
      [],
      { ...ks, version: 1 },
      { ...ks, version: '3' },
      { version: 3 },
      withCrypto({ cipher: 'aes-128-cbc' }),
      withCrypto({ kdf: 'argon2id' }),
      withParams({ prf: 'hmac-sha512' }),
      withParams({ dklen: 16 }),
      withParams({ c: 0 }),
      withParams({ c: 1.5 }),
      withCrypto({ cipherparams: { iv: 'abcd' } }),
      withCrypto({ ciphertext: 'zz'.repeat(32) }),
      withCrypto({ ciphertext: 'ab'.repeat(31) }),
      withCrypto({ mac: 'ab'.repeat(31) }),
      scryptParams(1000, 8),
      // 2 GiB of scrypt memory: refused up front, never attempted.
      scryptParams(2 ** 20, 16),
    ];
    for (const c of cases) expect(() => decryptKeystoreV3(c, 'pw'), JSON.stringify(c)?.slice(0, 80)).toThrow(/^KEYSTORE_UNSUPPORTED$/);
  });

  it('refuses hostile work factors up front, without running them', () => {
    const ks = encryptForTest(VECTOR_KEY, 'pw', FAST);
    const salt = 'ab'.repeat(32);
    const scrypt = (n: number, r: number, p: number) => ({ ...ks, crypto: { ...ks.crypto, kdf: 'scrypt', kdfparams: { dklen: 32, n, r, p, salt } } });
    const pbkdf2 = (c: number, dklen = 32) => ({ ...ks, crypto: { ...ks.crypto, kdf: 'pbkdf2', kdfparams: { c, dklen, prf: 'hmac-sha256', salt } } });
    const hostile = [
      scrypt(2 ** 19, 8, 1_024), // under the memory cap, but hours of CPU
      scrypt(2 ** 18, 33, 1),
      scrypt(2 ** 18, 8, 17),
      scrypt(2 ** 20, 8, 1), // N*r*p = 2^23, four times the geth standard
      scrypt(2 ** 19, 16, 1),
      pbkdf2(10_000_000, 1_024), // 32 blocks of 10M rounds
      pbkdf2(10_000_001),
      pbkdf2(262_144, 64),
    ];
    const started = performance.now();
    for (const h of hostile) expect(() => decryptKeystoreV3(h, 'pw'), JSON.stringify(h.crypto.kdfparams)).toThrow(/^KEYSTORE_UNSUPPORTED$/);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('refuses a keystore whose plaintext is not a usable secp256k1 key', () => {
    expect(() => decryptKeystoreV3(encryptForTest(`0x${'00'.repeat(32)}`, 'pw', FAST), 'pw')).toThrow(/^KEYSTORE_UNSUPPORTED$/);
    const n = '0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141';
    expect(() => decryptKeystoreV3(encryptForTest(n, 'pw', FAST), 'pw')).toThrow(/^KEYSTORE_UNSUPPORTED$/);
  });
});

describe('loadAccount', () => {
  const env = { TEST_KS_PASSWORD: FOUNDRY_PASSWORD };
  const outsideKeystore = () => {
    const p = join(tmp, `foundry-${++files}.json`);
    copyFileSync(FOUNDRY_FIXTURE, p);
    return p;
  };
  const keystoreAt = (path: string, passwordEnv = 'TEST_KS_PASSWORD'): KeySource => ({ kind: 'keystore', path, passwordEnv });
  const opts = (over: Partial<{ repoRoot: string; env: Record<string, string | undefined> }> = {}) => ({ repoRoot: REPO, env, ...over });

  it('loads a Foundry keystore from outside the repository', async () => {
    const r = await loadAccount('strategy', keystoreAt(outsideKeystore()), opts());
    expect(r.origin).toBe('keystore');
    expect(r.account.address).toBe(FOUNDRY_ADDRESS);
  });

  it('needs the password env var: KEY_PASSWORD_MISSING points at the config field', async () => {
    for (const e of [{}, { TEST_KS_PASSWORD: '' }]) {
      const err = await errorOf(() => loadAccount('risk', keystoreAt(outsideKeystore()), opts({ env: e })));
      expect(err.message).toBe('KEY_PASSWORD_MISSING: risk keystore needs a password: set the env variable named in keys.risk.passwordEnv');
    }
  });

  it('a password typed into passwordEnv by mistake is not repeated', async () => {
    const err = await errorOf(() => loadAccount('strategy', keystoreAt(outsideKeystore(), 'Correct_Horse_Battery_9'), opts({ env: {} })));
    expect(err.message).toMatch(/^KEY_PASSWORD_MISSING: /);
    expect(`${err.message}${err.stack}`).not.toContain('Correct_Horse');
  });

  it('a private key pasted into a path or a variable name is hidden in the error', async () => {
    const bare = generatePrivateKey().slice(2);
    const missing = await errorOf(() => loadAccount('strategy', keystoreAt(join(tmp, `0x${bare}`)), opts()));
    expect(missing.message).toMatch(/^KEY_FILE_MISSING: strategy key file not found: .*<hidden: 64\+ hex digits>$/);
    expect(missing.message).not.toContain(bare.slice(0, 12));
    const variable = await errorOf(() => loadAccount('risk', { kind: 'envFile', path: tmpFile('A=1\n'), variable: `v${bare}` }, opts()));
    expect(variable.message).toMatch(/^KEY_VARIABLE_MISSING: /);
    expect(variable.message).not.toContain(bare.slice(0, 12));
  });

  it('refuses a hard-linked key file: another name for it could sit inside the repository', async () => {
    const p = outsideKeystore();
    linkSync(p, `${p}.second-name`);
    const err = await errorOf(() => loadAccount('strategy', keystoreAt(p), opts()));
    expect(err.message).toMatch(/^KEY_FILE_HARDLINKED: strategy key file has 2 hard links/);
  });

  it('refuses something that is not a regular file', async () => {
    const dir = join(tmp, `dir-${++files}`);
    mkdirSync(dir);
    const err = await errorOf(() => loadAccount('strategy', keystoreAt(dir), opts()));
    expect(err.message).toMatch(/^KEY_FILE_UNREADABLE: strategy key file is not a regular file: /);
  });

  it('a wrong password is KEYSTORE_BAD_PASSWORD with the role and file, never the password', async () => {
    const err = await errorOf(() => loadAccount('relayer', keystoreAt(outsideKeystore()), opts({ env: { TEST_KS_PASSWORD: 'hunter2-wrong' } })));
    expect(err.message).toMatch(/^KEYSTORE_BAD_PASSWORD: relayer keystore /);
    expect(`${err.message}${err.stack}`).not.toContain('hunter2-wrong');
  });

  it('a file that is not JSON is KEYSTORE_UNSUPPORTED without echoing its content', async () => {
    const err = await errorOf(() => loadAccount('strategy', keystoreAt(tmpFile('secret-looking-content {')), opts()));
    expect(err.message).toMatch(/^KEYSTORE_UNSUPPORTED: strategy keystore .* is not JSON$/);
    expect(err.message).not.toContain('secret-looking-content');
  });

  describe('refuses key files inside the repository (KEY_FILE_INSIDE_REPO)', () => {
    const refused = async (path: string, repoRoot = REPO) => {
      const err = await errorOf(() => loadAccount('strategy', keystoreAt(path), opts({ repoRoot })));
      expect(err.message).toMatch(/^KEY_FILE_INSIDE_REPO: strategy key file must live outside the repository: /);
    };

    it('by absolute and relative path', async () => {
      await refused(FOUNDRY_FIXTURE);
      await refused(relative(process.cwd(), FOUNDRY_FIXTURE));
      await refused(join(REPO, 'tests', '..', 'tests', 'fixtures', 'test-only-throwaway.keystore.json'));
    });

    it.runIf(process.platform === 'win32')('in another letter case (Windows paths are case-insensitive)', async () => {
      await refused(FOUNDRY_FIXTURE.toUpperCase());
    });

    it('through a link that lives outside the repository (real paths are compared)', async () => {
      // A stand-in repository inside the temp dir, so no link ever points into the real tree.
      const root = join(tmp, `repo-${++files}`);
      mkdirSync(join(root, 'keys'), { recursive: true });
      copyFileSync(FOUNDRY_FIXTURE, join(root, 'keys', 'k.json'));
      const link = join(tmp, `link-${++files}`);
      try {
        symlinkSync(join(root, 'keys'), link, 'junction'); // a junction needs no privilege on Windows
      } catch {
        return; // links unavailable here; the path tests above still cover the comparison
      }
      await refused(join(link, 'k.json'), root);
      // The same file through the link is accepted when the stand-in is not the root.
      expect((await loadAccount('strategy', keystoreAt(join(link, 'k.json')), opts())).account.address).toBe(FOUNDRY_ADDRESS);
    });

    it('for env files too, and a sibling directory whose name starts with ".." is not mistaken for outside', async () => {
      const root = join(tmp, `repo-${++files}`);
      mkdirSync(join(root, '..dotted'), { recursive: true });
      const envPath = join(root, '..dotted', 'keys.env');
      writeFileSync(envPath, `STRATEGY_KEY=${generatePrivateKey()}\n`);
      const err = await errorOf(() => loadAccount('strategy', { kind: 'envFile', path: envPath, variable: 'STRATEGY_KEY' }, opts({ repoRoot: root })));
      expect(err.message).toMatch(/^KEY_FILE_INSIDE_REPO: /);
    });

    it('expands a leading ~ before comparing', async () => {
      // `~` is the home directory itself; with the home directory as the root it is inside, which proves the expansion.
      await refused('~', homedir());
    });
  });

  it('a missing file is KEY_FILE_MISSING', async () => {
    const err = await errorOf(() => loadAccount('strategy', keystoreAt(join(tmp, 'nope.json')), opts()));
    expect(err.message).toMatch(/^KEY_FILE_MISSING: strategy key file not found: /);
  });

  describe('envFile', () => {
    const keys = { s: generatePrivateKey(), r: generatePrivateKey(), x: generatePrivateKey(), d: generatePrivateKey(), c: generatePrivateKey() };
    const text = [
      `${BOM}# throwaway keys generated for this test run`,
      '',
      'OTHER_SETTING=hello world',
      `STRATEGY_KEY=${keys.s}`,
      `export RISK_KEY="${keys.r}"`,
      `RELAYER_KEY = '${keys.x.toUpperCase().replace('0X', '0x')}'   # quoted, upper-case hex, trailing comment`,
      `PLAIN_KEY=${keys.d} # trailing comment`,
      `  # COMMENTED_KEY=${keys.c}`,
      '',
    ].join('\r\n');
    const envPath = () => tmpFile(text, `keys-${++files}.env`);
    const fromEnv = (variable: string, path = envPath()) => loadAccount('strategy', { kind: 'envFile', path, variable }, opts());

    it('reads VARIABLE=0x... lines: comments, export, quotes, CRLF, BOM', async () => {
      const path = envPath();
      expect((await fromEnv('STRATEGY_KEY', path)).account.address).toBe(privateKeyToAccount(keys.s).address);
      expect((await fromEnv('RISK_KEY', path)).account.address).toBe(privateKeyToAccount(keys.r).address);
      expect((await fromEnv('RELAYER_KEY', path)).account.address).toBe(privateKeyToAccount(keys.x).address);
      expect((await fromEnv('PLAIN_KEY', path)).account.address).toBe(privateKeyToAccount(keys.d).address);
      expect((await fromEnv('STRATEGY_KEY', path)).origin).toBe('envFile');
    });

    it('a commented-out or absent variable is KEY_VARIABLE_MISSING', async () => {
      expect((await errorOf(() => fromEnv('COMMENTED_KEY'))).message).toMatch(/^KEY_VARIABLE_MISSING: strategy key COMMENTED_KEY is not set in /);
      expect((await errorOf(() => fromEnv('NOT_THERE'))).message).toMatch(/^KEY_VARIABLE_MISSING: /);
    });

    it('two assignments of the same variable are refused', async () => {
      const path = tmpFile(`STRATEGY_KEY=${keys.s}\nSTRATEGY_KEY=${keys.r}\n`);
      expect((await errorOf(() => fromEnv('STRATEGY_KEY', path))).message).toMatch(/^KEY_VARIABLE_DUPLICATE: /);
    });

    it('a malformed or out-of-range value is KEY_INVALID and is never echoed', async () => {
      const bad = [
        keys.s.slice(0, -2),
        keys.s.slice(2),
        `${keys.s.slice(0, -1)}g`,
        `0x${'00'.repeat(32)}`,
        '0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141',
      ];
      for (const value of bad) {
        const err = await errorOf(() => fromEnv('K', tmpFile(`K=${value}\n`)));
        expect(err.message).toMatch(/^KEY_INVALID: strategy key/);
        expect(`${err.message}${err.stack}`).not.toContain(value.replace(/^0x/, '').slice(0, 40));
      }
    });
  });

  it('ephemeral: a fresh key every time', async () => {
    const a = await loadAccount('strategy', { kind: 'ephemeral' }, opts());
    const b = await loadAccount('strategy', { kind: 'ephemeral' }, opts());
    expect(a.origin).toBe('ephemeral');
    expect(a.account.address).not.toBe(b.account.address);
  });

  it('returns only the account and its origin; the private key is not a property', async () => {
    const key = generatePrivateKey();
    const r = await loadAccount('risk', { kind: 'envFile', path: tmpFile(`RISK_KEY=${key}\n`), variable: 'RISK_KEY' }, opts());
    expect(Object.keys(r).sort()).toEqual(['account', 'origin']);
    expect(JSON.stringify(r)).not.toContain(key.slice(2));
    expect(r.account.address).toBe(privateKeyToAccount(key).address);
  });

  it('no error message carries a password or key material', async () => {
    const key = generatePrivateKey();
    const secrets = [FOUNDRY_PASSWORD, 'wrong-password-xyz', key.slice(2)];
    const failures = [
      () => loadAccount('strategy', keystoreAt(outsideKeystore()), opts({ env: { TEST_KS_PASSWORD: 'wrong-password-xyz' } })),
      () => loadAccount('strategy', keystoreAt(FOUNDRY_FIXTURE), opts()),
      () => loadAccount('strategy', { kind: 'envFile', path: tmpFile(`A=${key}\n`), variable: 'B' }, opts()),
      () => loadAccount('strategy', { kind: 'envFile', path: tmpFile(`A=${key}x\n`), variable: 'A' }, opts()),
      () => loadAccount('strategy', { kind: 'envFile', path: tmpFile(`A=${key}\nA=${key}\n`), variable: 'A' }, opts()),
      () => decryptKeystoreV3(foundryJson(), 'wrong-password-xyz'),
      () => assertSignerMatches('strategy', key, FOUNDRY_ADDRESS),
    ];
    for (const f of failures) {
      const err = await errorOf(f);
      for (const s of secrets) expect(`${err.message}\n${err.stack}`).not.toContain(s);
    }
  });
});

describe('assertSignerMatches', () => {
  it('passes for the same address in any letter case', () => {
    expect(() => assertSignerMatches('strategy', FOUNDRY_ADDRESS, FOUNDRY_ADDRESS.toLowerCase() as Hex)).not.toThrow();
  });

  it('throws SIGNER_MISMATCH_<ROLE> naming both addresses', () => {
    expect(() => assertSignerMatches('risk', FOUNDRY_ADDRESS, VECTOR_ADDRESS)).toThrow(
      `SIGNER_MISMATCH_RISK: the risk key is ${FOUNDRY_ADDRESS}, expected ${VECTOR_ADDRESS}`,
    );
    expect(() => assertSignerMatches('strategy', VECTOR_ADDRESS, FOUNDRY_ADDRESS)).toThrow(/^SIGNER_MISMATCH_STRATEGY: /);
    expect(() => assertSignerMatches('relayer', VECTOR_ADDRESS, FOUNDRY_ADDRESS)).toThrow(/^SIGNER_MISMATCH_RELAYER: /);
  });

  it('does not echo a value that is not an address (a private key passed by mistake)', () => {
    const key = generatePrivateKey();
    expect(() => assertSignerMatches('strategy', key, FOUNDRY_ADDRESS)).toThrow(
      `SIGNER_MISMATCH_STRATEGY: the strategy key is <not an address>, expected ${FOUNDRY_ADDRESS}`,
    );
  });
});
