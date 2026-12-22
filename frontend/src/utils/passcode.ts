const PASSCODE_HASH_KEY = "nodes-todo-passcode-hash";
const PASSCODE_UNLOCKED_KEY = "nodes-todo-passcode-unlocked";

const PASSCODE_ATTEMPTS_KEY = "nodes-todo-passcode-attempts";

// A passcode is short, so guessing every one of them from its hash is only a
// matter of time. A slow, salted hash makes that time long.
const HASH_ITERATIONS = 600_000;
const FREE_ATTEMPTS = 5;
const FIRST_WAIT_MS = 30_000;
const LONGEST_WAIT_MS = 15 * 60_000;

const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const fromHex = (hex: string) =>
  Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));

async function slowHash(passcode: string, salt: Uint8Array<ArrayBuffer>, iterations: number) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(passcode), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    256
  );
  return toHex(new Uint8Array(bits));
}

export async function hashPasscode(passcode: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2:${HASH_ITERATIONS}:${toHex(salt)}:${await slowHash(passcode, salt, HASH_ITERATIONS)}`;
}

async function matchesHash(passcode: string, stored: string) {
  const [scheme, iterations, salt, hash] = stored.split(":");
  if (scheme === "pbkdf2" && salt) {
    return (await slowHash(passcode, fromHex(salt), Number(iterations))) === hash;
  }
  // Set by an older version: a plain SHA-256.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(passcode));
  return toHex(new Uint8Array(digest)) === stored;
}

function readAttempts(): { failed: number; waitUntil: number } {
  try {
    const { failed, waitUntil } = JSON.parse(localStorage.getItem(PASSCODE_ATTEMPTS_KEY) ?? "{}");
    return { failed: Number(failed) || 0, waitUntil: Number(waitUntil) || 0 };
  } catch {
    return { failed: 0, waitUntil: 0 };
  }
}

/** How long until the next attempt is allowed, after too many wrong ones. */
export function getPasscodeWaitMs() {
  // Capped, so that a corrected clock cannot lock the owner out for days.
  return Math.min(LONGEST_WAIT_MS, Math.max(0, readAttempts().waitUntil - Date.now()));
}

function recordWrongAttempt() {
  const failed = readAttempts().failed + 1;
  const wait =
    failed < FREE_ATTEMPTS ? 0 : Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** (failed - FREE_ATTEMPTS));
  localStorage.setItem(PASSCODE_ATTEMPTS_KEY, JSON.stringify({ failed, waitUntil: Date.now() + wait }));
}

export function readStoredPasscodeHash() {
  return localStorage.getItem(PASSCODE_HASH_KEY);
}

export function storePasscodeHash(hash: string) {
  localStorage.setItem(PASSCODE_HASH_KEY, hash);
  localStorage.removeItem(PASSCODE_ATTEMPTS_KEY);
}

export function clearStoredPasscode() {
  localStorage.removeItem(PASSCODE_HASH_KEY);
  localStorage.removeItem(PASSCODE_ATTEMPTS_KEY);
  sessionStorage.removeItem(PASSCODE_UNLOCKED_KEY);
}

export function isPasscodeUnlockedForSession() {
  return sessionStorage.getItem(PASSCODE_UNLOCKED_KEY) === "true";
}

export function markPasscodeUnlocked() {
  sessionStorage.setItem(PASSCODE_UNLOCKED_KEY, "true");
}

export function lockPasscodeSession() {
  sessionStorage.removeItem(PASSCODE_UNLOCKED_KEY);
}

export async function verifyPasscode(passcode: string) {
  const stored = readStoredPasscodeHash();
  if (!stored || getPasscodeWaitMs() > 0) return false;
  if (!(await matchesHash(passcode, stored))) {
    recordWrongAttempt();
    return false;
  }
  localStorage.removeItem(PASSCODE_ATTEMPTS_KEY);
  if (!stored.startsWith("pbkdf2:")) storePasscodeHash(await hashPasscode(passcode));
  return true;
}
