import { afterEach, expect, test, vi } from "vitest";
import { authMailReady, sendAuthMail } from "./authEmail";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const verification = {
  to: "test@example.com",
  subject: "Verify your HandleFast email",
  text: "Verification link https://app.example/verify?token=private",
  html: '<a href="https://app.example/verify?token=private">Verify</a>',
};
function configure() {
  vi.stubEnv("AUTH_EMAIL_FROM", "HandleFast <auth@handlefast.io>");
  vi.stubEnv("RESEND_AUTH_API_KEY", "re_fixture");
  vi.stubEnv("SES_AUTH_CREDENTIALS", undefined);
}
test("Resend verification needs no AWS credentials and deduplicates each private link separately", async () => {
  configure();
  expect(authMailReady()).toBe(true);
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ id: "sent" }));
  vi.stubGlobal("fetch", fetcher);
  await sendAuthMail(verification);
  await sendAuthMail(verification);
  await sendAuthMail({ ...verification, text: "new link" });
  const calls = fetcher.mock.calls;
  const keys = calls.map(([, init]) => new Headers(init.headers).get("Idempotency-Key"));
  expect(keys[0]).toMatch(/^handlefast-auth\/[a-f0-9]{64}$/);
  expect(keys[0]).toBe(keys[1]);
  expect(keys[0]).not.toBe(keys[2]);
  const [url, init] = calls[0];
  expect(url).toBe("https://api.resend.com/emails");
  expect(init).toMatchObject({
    method: "POST",
    redirect: "error",
    headers: { Authorization: "Bearer re_fixture" },
  });
  expect(JSON.parse(String(init.body))).toEqual({
    ...verification,
    from: "HandleFast <auth@handlefast.io>",
    to: [verification.to],
  });
});
test.each([
  403, 429, 500, 200,
])("Resend error %i never replays the link via SES or includes the response body", async (status) => {
  configure();
  vi.stubEnv("SES_REGION", "eu-west-1");
  vi.stubEnv(
    "SES_AUTH_CREDENTIALS",
    JSON.stringify({ accessKeyId: "example", secretAccessKey: "test" }),
  );
  const fetcher = vi.fn(async () => Response.json({ detail: "private" }, { status }));
  vi.stubGlobal("fetch", fetcher);
  await expect(sendAuthMail(verification)).rejects.toThrow(
    status === 200
      ? "Missing Resend delivery ID."
      : `Resend authentication email failed (${status}).`,
  );
  expect(fetcher).toHaveBeenCalledTimes(1);
});
