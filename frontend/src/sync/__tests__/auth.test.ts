import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = {
  getSession: vi.fn(),
  exchangeCodeForSession: vi.fn(),
  verifyOtp: vi.fn(),
};
vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => true } }));
vi.mock("../supabase", () => ({ AUTH_STORAGE_KEY: "test", supabase: { auth } }));

const { handleAuthRedirect } = await import("../auth");
const LINK = "com.namans.todo://auth/callback";

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  auth.getSession.mockReset().mockResolvedValue({ data: { session: null }, error: null });
  auth.exchangeCodeForSession.mockReset().mockResolvedValue({ error: null });
  auth.verifyOtp.mockReset().mockResolvedValue({ error: null });
});

describe("email links that open the app", () => {
  it("signs in with a code", async () => {
    expect(await handleAuthRedirect(`${LINK}?code=abc`)).toBe(true);
    expect(auth.exchangeCodeForSession).toHaveBeenCalledWith("abc");
  });

  it("signs in with a token hash", async () => {
    expect(await handleAuthRedirect(`${LINK}?token_hash=h&type=magiclink`)).toBe(true);
    expect(auth.verifyOtp).toHaveBeenCalledWith({ token_hash: "h", type: "email" });
  });

  it("never replaces the account of someone who is signed in", async () => {
    auth.getSession.mockResolvedValue({ data: { session: { user: { id: "A" } } }, error: null });
    expect(await handleAuthRedirect(`${LINK}?code=abc`)).toBe(false);
    expect(await handleAuthRedirect(`${LINK}?token_hash=h&type=email`)).toBe(false);
    expect(await handleAuthRedirect(`${LINK}#error=access_denied`)).toBe(false);
    expect(auth.exchangeCodeForSession).not.toHaveBeenCalled();
    expect(auth.verifyOtp).not.toHaveBeenCalled();
  });

  it("does not accept a ready-made login, which could be anyone's", async () => {
    expect(await handleAuthRedirect(`${LINK}#access_token=x&refresh_token=y&type=signup`)).toBe(false);
  });

  it("explains a link that is refused or has expired", async () => {
    auth.exchangeCodeForSession.mockResolvedValue({ error: { message: "invalid grant" } });
    await expect(handleAuthRedirect(`${LINK}?code=used`)).rejects.toThrow("may have expired");
    await expect(handleAuthRedirect(`${LINK}#error=access_denied&error_code=otp_expired`)).rejects.toThrow("may have expired");
  });

  it("ignores other addresses", async () => {
    expect(await handleAuthRedirect("com.namans.todo://auth/callback")).toBe(false);
  });
});
