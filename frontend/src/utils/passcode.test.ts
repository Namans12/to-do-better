import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearStoredPasscode,
  getPasscodeWaitMs,
  hashPasscode,
  readStoredPasscodeHash,
  storePasscodeHash,
  verifyPasscode,
} from "./passcode";

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
}
const OLD_HASH_OF_1234 = "03ac674216f3e15c761ee1a5e255f067953623c8b388b4459e13f978d7c846f4";
const fail = async (times: number) => {
  for (let i = 0; i < times; i++) expect(await verifyPasscode("0000")).toBe(false);
};

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("sessionStorage", memoryStorage());
  vi.useFakeTimers({ toFake: ["Date"] });
  storePasscodeHash(OLD_HASH_OF_1234);
});

describe("passcode", () => {
  it("accepts only the right one, and salts it", async () => {
    const hash = await hashPasscode("4711");
    storePasscodeHash(hash);
    expect(await verifyPasscode("4712")).toBe(false);
    expect(await verifyPasscode("4711")).toBe(true);
    expect(await hashPasscode("4711")).not.toBe(hash);
  });

  it("still accepts one set by an older version, and upgrades it", async () => {
    expect(await verifyPasscode("0000")).toBe(false);
    expect(readStoredPasscodeHash()).toBe(OLD_HASH_OF_1234);
    expect(await verifyPasscode("1234")).toBe(true);
    expect(readStoredPasscodeHash()).toMatch(/^pbkdf2:600000:[0-9a-f]{32}:[0-9a-f]{64}$/);
    expect(await verifyPasscode("1234")).toBe(true);
  });

  it("makes you wait after five wrong attempts, longer each time", async () => {
    await fail(4);
    expect(getPasscodeWaitMs()).toBe(0);
    await fail(1);
    expect(getPasscodeWaitMs()).toBe(30_000);
    expect(await verifyPasscode("1234")).toBe(false); // not even the right one
    vi.advanceTimersByTime(30_000);
    await fail(1);
    expect(getPasscodeWaitMs()).toBe(60_000);
    vi.advanceTimersByTime(60_000);
    expect(await verifyPasscode("1234")).toBe(true);
    expect(await verifyPasscode("0000")).toBe(false);
    expect(getPasscodeWaitMs()).toBe(0);
  });

  it("never waits more than 15 minutes, even if the clock was wrong", async () => {
    for (let i = 0; i < 20; i++) {
      await fail(1);
      vi.advanceTimersByTime(getPasscodeWaitMs());
    }
    await fail(1);
    expect(getPasscodeWaitMs()).toBe(15 * 60_000);
    vi.setSystemTime(0);
    expect(getPasscodeWaitMs()).toBe(15 * 60_000);
  });

  it("starts over with a new passcode", async () => {
    await fail(5);
    clearStoredPasscode();
    expect(getPasscodeWaitMs()).toBe(0);
  });
});
