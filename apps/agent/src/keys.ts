import { createDecipheriv, pbkdf2Sync, scryptSync, timingSafeEqual } from 'node:crypto';
import type { Stats } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { concat, isAddress, keccak256, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { expandHome, type KeySource } from './config.js';

/**
 * Signing keys for the three roles. Key material never leaves this module except inside the viem account: no error
 * message, log line or return value carries a private key or a password. Errors name the role, the file and the config
 * field, never a value, and hide any run of 64+ hex digits.
 */
export type Role = 'strategy' | 'risk' | 'relayer';

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
// Work bounds, so a hostile file cannot pin the CPU or exhaust memory: the geth "standard" keystore (N = 2^18, r = 8,
// p = 1) is N*r*p = 2^21 and 256 MiB. Up to twice that work (about 4 s here) and 1 GiB is run; anything more is refused.
const MAX_SCRYPT_WORK = 2 ** 22;
const MAX_SCRYPT_MEMORY = 2 ** 30;
const MAX_SCRYPT_R = 32;
const MAX_SCRYPT_P = 16;
// About 3 s for a 32-byte key; pbkdf2 keystores commonly use 262,144.
const MAX_PBKDF2_ROUNDS = 10_000_000;

type Kdf = { kind: 'scrypt'; n: number; r: number; p: number; dklen: number; salt: Buffer } | { kind: 'pbkdf2'; c: number; dklen: number; salt: Buffer };
interface Keystore {
  iv: Buffer;
  ciphertext: Buffer;
  mac: Buffer;
  kdf: Kdf;
}

const unsupported = (): never => {
  throw Error('KEYSTORE_UNSUPPORTED');
};
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const intIn = (v: unknown, min: number, max: number): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max ? v : unsupported());
const hexBytes = (v: unknown, minLen: number, maxLen = minLen): Buffer => {
  if (typeof v !== 'string') return unsupported();
  const h = /^0x/i.test(v) ? v.slice(2) : v;
  if (h.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(h) || h.length / 2 < minLen || h.length / 2 > maxLen) return unsupported();
  return Buffer.from(h, 'hex');
};
/** Blen + Vlen in OpenSSL's scrypt: 128 r p + 128 r (N + 2). */
const scryptMemory = (n: number, r: number, p: number) => 128 * r * (n + p + 2);

function parseKeystore(json: unknown): Keystore {
  if (!isObject(json) || json.version !== 3) return unsupported();
  // Some wallets wrote "Crypto"; geth reads both.
  const c = json.crypto ?? json.Crypto;
  if (!isObject(c) || c.cipher !== 'aes-128-ctr' || !isObject(c.cipherparams) || !isObject(c.kdfparams)) return unsupported();
  const kp = c.kdfparams;
  const base = { iv: hexBytes(c.cipherparams.iv, 16), ciphertext: hexBytes(c.ciphertext, 32), mac: hexBytes(c.mac, 32) };
  // Exactly the 32 bytes the format uses (16 for AES, 16 for the MAC); a longer key only multiplies the work.
  const dklen = intIn(kp.dklen, 32, 32);
  const salt = hexBytes(kp.salt, 1, 1024);
  if (c.kdf === 'scrypt') {
    const n = intIn(kp.n, 2, 2 ** 22);
    const r = intIn(kp.r, 1, MAX_SCRYPT_R);
    const p = intIn(kp.p, 1, MAX_SCRYPT_P);
    if ((n & (n - 1)) !== 0 || n * r * p > MAX_SCRYPT_WORK || scryptMemory(n, r, p) > MAX_SCRYPT_MEMORY) return unsupported();
    return { ...base, kdf: { kind: 'scrypt', n, r, p, dklen, salt } };
  }
  if (c.kdf === 'pbkdf2') {
    if (kp.prf !== 'hmac-sha256') return unsupported();
    return { ...base, kdf: { kind: 'pbkdf2', c: intIn(kp.c, 1, MAX_PBKDF2_ROUNDS), dklen, salt } };
  }
  return unsupported();
}

function deriveKey(kdf: Kdf, password: string): Buffer {
  const pw = Buffer.from(password, 'utf8');
  try {
    if (kdf.kind === 'pbkdf2') return pbkdf2Sync(pw, kdf.salt, kdf.c, kdf.dklen, 'sha256');
    return scryptSync(pw, kdf.salt, kdf.dklen, { N: kdf.n, r: kdf.r, p: kdf.p, maxmem: scryptMemory(kdf.n, kdf.r, kdf.p) + 2 ** 20 });
  } catch {
    // OpenSSL also enforces RFC 7914's N < 2^(16 r); such a file (r = 1 with N >= 2^16) cannot be opened here.
    return unsupported();
  } finally {
    pw.fill(0);
  }
}

const isSecretKey = (k: Buffer) => {
  if (k.length !== 32) return false;
  const n = BigInt(`0x${k.toString('hex')}`);
  return n > 0n && n < SECP256K1_N;
};

/**
 * Web3 Secret Storage v3 (what `cast wallet new` and `cast wallet import` write): scrypt or pbkdf2 (hmac-sha256),
 * aes-128-ctr, and the MAC keccak256(derivedKey[16..32] ++ ciphertext) checked before anything is decrypted.
 * Throws KEYSTORE_BAD_PASSWORD (MAC mismatch) or KEYSTORE_UNSUPPORTED (anything it cannot or will not open).
 */
export function decryptKeystoreV3(json: unknown, password: string): Hex {
  const ks = parseKeystore(json);
  if (typeof password !== 'string') throw Error('KEYSTORE_BAD_PASSWORD');
  const derived = deriveKey(ks.kdf, password);
  try {
    const mac = keccak256(concat([derived.subarray(16, 32), ks.ciphertext]), 'bytes');
    if (!timingSafeEqual(mac, ks.mac)) throw Error('KEYSTORE_BAD_PASSWORD');
    const decipher = createDecipheriv('aes-128-ctr', derived.subarray(0, 16), ks.iv);
    const key = Buffer.concat([decipher.update(ks.ciphertext), decipher.final()]);
    try {
      if (!isSecretKey(key)) throw Error('KEYSTORE_UNSUPPORTED');
      return `0x${key.toString('hex')}`;
    } finally {
      key.fill(0);
    }
  } finally {
    derived.fill(0);
  }
}

// Details echo paths and variable names. A key pasted into one of those fields must not come back out (the config
// refuses such values; this covers a KeySource built by hand), so any run of 64+ hex digits is hidden.
const fail = (code: string, detail: string): never => {
  throw Error(`${code}: ${detail.replace(/[0-9a-fA-F]{64,}/g, '<hidden: 64+ hex digits>')}`);
};
const errnoCode = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code ?? 'error';

const isInside = (root: string, target: string) => {
  const rel = relative(root, target);
  return rel === '' || !(rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel));
};

/** Resolves `~`, follows links, and refuses a file whose real path is inside the repository (where it could be committed). */
async function keyFile(role: Role, path: string, repoRoot: string): Promise<string> {
  if (typeof path !== 'string' || path === '') return fail('KEY_SOURCE_INVALID', `${role} key source has no path`);
  const wanted = resolve(expandHome(path));
  let real: string;
  try {
    real = await realpath(wanted);
  } catch {
    return fail('KEY_FILE_MISSING', `${role} key file not found: ${wanted}`);
  }
  let root = resolve(repoRoot);
  try {
    root = await realpath(root);
  } catch {
    // A root that does not exist cannot contain the file; compare against the resolved path.
  }
  if (isInside(root, real)) fail('KEY_FILE_INSIDE_REPO', `${role} key file must live outside the repository: ${real}`);
  let st: Stats;
  try {
    st = await stat(real);
  } catch (err) {
    return fail('KEY_FILE_UNREADABLE', `${role} key file ${real} (${errnoCode(err)})`);
  }
  if (!st.isFile()) fail('KEY_FILE_UNREADABLE', `${role} key file is not a regular file: ${real}`);
  // A hard link has no "real" path to compare: another name for the same file could sit inside the repository.
  if (st.nlink > 1) fail('KEY_FILE_HARDLINKED', `${role} key file has ${st.nlink} hard links; keep one copy, outside the repository: ${real}`);
  return real;
}

const BOM_PREFIX = new RegExp(`^${String.fromCharCode(0xfeff)}`);

async function readKeyText(role: Role, file: string): Promise<string> {
  try {
    return (await readFile(file, 'utf8')).replace(BOM_PREFIX, '');
  } catch (err) {
    return fail('KEY_FILE_UNREADABLE', `${role} key file ${file} (${errnoCode(err)})`);
  }
}

const ENV_LINE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

/** Every value assigned to `variable`: blank lines and # comments skipped, `export ` allowed, optional quotes, trailing # comment dropped. */
function envFileValues(text: string, variable: string): string[] {
  const values: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t === '' || t.startsWith('#')) continue;
    const m = ENV_LINE.exec(t);
    if (!m || m[1] !== variable) continue;
    const v = m[2]!.trim();
    const quoted = /^(["'])(.*)\1(?:\s+#.*)?$/.exec(v);
    values.push(quoted ? quoted[2]! : v.replace(/\s+#.*$/, ''));
  }
  return values;
}

function toAccount(role: Role, key: string): PrivateKeyAccount {
  try {
    return privateKeyToAccount(key.toLowerCase() as Hex);
  } catch {
    // viem's own message may quote the input, so it is replaced.
    return fail('KEY_INVALID', `${role} key is not a valid secp256k1 private key`);
  }
}

/**
 * keystore: Web3 Secret Storage v3, password from env[passwordEnv]. envFile: a dotenv-style file with `variable=0x...`.
 * Refuses any key file inside the repo root (KEY_FILE_INSIDE_REPO). ephemeral: a fresh random key (PAPER_VIRTUAL only;
 * the config enforces that).
 */
export async function loadAccount(
  role: Role,
  source: KeySource,
  opts: { repoRoot: string; env: Record<string, string | undefined> },
): Promise<{ account: PrivateKeyAccount; origin: 'keystore' | 'envFile' | 'ephemeral' }> {
  switch (source.kind) {
    case 'ephemeral':
      return { account: privateKeyToAccount(generatePrivateKey()), origin: 'ephemeral' };
    case 'keystore': {
      const file = await keyFile(role, source.path, opts.repoRoot);
      const password = opts.env[source.passwordEnv];
      // An empty password protects nothing; treat it as missing. The variable's name is not repeated: a password typed
      // into passwordEnv by mistake would be printed with it.
      if (password === undefined || password === '') {
        return fail('KEY_PASSWORD_MISSING', `${role} keystore needs a password: set the env variable named in keys.${role}.passwordEnv`);
      }
      const text = await readKeyText(role, file);
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        return fail('KEYSTORE_UNSUPPORTED', `${role} keystore ${file} is not JSON`);
      }
      let key: Hex;
      try {
        key = decryptKeystoreV3(json, password);
      } catch (err) {
        const code = err instanceof Error && err.message === 'KEYSTORE_BAD_PASSWORD' ? 'KEYSTORE_BAD_PASSWORD' : 'KEYSTORE_UNSUPPORTED';
        return fail(code, `${role} keystore ${file}`);
      }
      return { account: toAccount(role, key), origin: 'keystore' };
    }
    case 'envFile': {
      const file = await keyFile(role, source.path, opts.repoRoot);
      const values = envFileValues(await readKeyText(role, file), source.variable);
      if (values.length === 0) return fail('KEY_VARIABLE_MISSING', `${role} key ${source.variable} is not set in ${file}`);
      // Two assignments of one key is an editing mistake; picking either could sign with the wrong key.
      if (values.length > 1) return fail('KEY_VARIABLE_DUPLICATE', `${role} key ${source.variable} is set ${values.length} times in ${file}`);
      if (!/^0x[0-9a-fA-F]{64}$/.test(values[0]!)) return fail('KEY_INVALID', `${role} key ${source.variable} in ${file} is not 0x followed by 64 hex digits`);
      return { account: toAccount(role, values[0]!), origin: 'envFile' };
    }
    default:
      return fail('KEY_SOURCE_INVALID', `${role} key source kind is not keystore, envFile or ephemeral`);
  }
}

/** Throws SIGNER_MISMATCH_<ROLE> unless both are the same address (any case). Only valid addresses are echoed. */
export function assertSignerMatches(role: Role, actual: Address, expected: Address): void {
  const valid = (a: unknown): a is Address => typeof a === 'string' && isAddress(a, { strict: false });
  if (valid(actual) && valid(expected) && actual.toLowerCase() === expected.toLowerCase()) return;
  const show = (a: unknown) => (valid(a) ? a : '<not an address>');
  throw Error(`SIGNER_MISMATCH_${role.toUpperCase()}: the ${role} key is ${show(actual)}, expected ${show(expected)}`);
}
