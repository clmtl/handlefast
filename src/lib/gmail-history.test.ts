import { afterEach, expect, test, vi } from "vitest";
import { importGmailHistory } from "./gmail-history";

afterEach(() => vi.unstubAllGlobals());

test("imports each thread in chronological order, paginates, and keeps Google's token off HandleFast", async () => {
  const requests = vi.fn(async (path: string | URL, init?: RequestInit) => {
    const url = new URL(path, "https://handlefast.example");
    if (url.origin === "https://handlefast.example") {
      expect(new Headers(init?.headers).has("Authorization")).toBe(false);
      expect(url.searchParams.get("source")).toBe("gmail");
      return Response.json({
        result: url.searchParams.get("date") === "1" ? "duplicate" : "imported",
      });
    }
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer synthetic-token");
    if (url.pathname.endsWith("/threads")) {
      expect(url.searchParams.get("q")).toContain('to:"sav@example.com"');
      return Response.json(
        url.searchParams.has("pageToken")
          ? {}
          : { threads: [{ id: "thread-a" }], nextPageToken: "next" },
      );
    }
    if (url.pathname.endsWith("/threads/thread-a"))
      return Response.json({
        messages: [
          { id: "reply", internalDate: "2" },
          { id: "customer", internalDate: "1" },
          { id: "draft", internalDate: "3", labelIds: ["DRAFT"] },
        ],
      });
    return Response.json({ raw: btoa("MIME message") });
  });
  vi.stubGlobal("fetch", requests);
  const report = vi.fn();
  expect(
    await importGmailHistory({
      token: "synthetic-token",
      address: "sav@example.com",
      shopId: "shop",
      signal: new AbortController().signal,
      report,
    }),
  ).toEqual({ imported: 1, duplicate: 1, skipped: 1 });
  const urls = requests.mock.calls.map(([path]) => String(path));
  expect(urls[2]).toContain("/messages/customer");
  expect(urls[4]).toContain("/messages/reply");
  expect(urls[6]).toContain("pageToken=next");
  expect(report).toHaveBeenCalledTimes(3);
});

test("checks the signed-in Gmail mailbox and searches both the public and Gmail addresses", async () => {
  const gmail = "team.shop@gmail.com";
  const options = {
    token: "synthetic-token",
    address: "shop@example.com",
    mailbox: gmail,
    shopId: "shop",
    signal: new AbortController().signal,
    report: vi.fn(),
  };
  const fetcher = vi.fn(async (path: URL) => {
    if (path.pathname.endsWith("/profile")) return Response.json({ emailAddress: gmail });
    const search = path.searchParams.get("q");
    expect(search).toContain(`to:"${gmail}"`);
    expect(search).toContain('from:"shop@example.com"');
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetcher);
  expect(await importGmailHistory(options)).toEqual({ imported: 0, duplicate: 0, skipped: 0 });
  fetcher.mockClear();
  fetcher.mockResolvedValueOnce(Response.json({ emailAddress: "another@example.com" }));
  await expect(importGmailHistory(options)).rejects.toThrow("GmailWrongMailbox");
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test("can fetch only the Gmail threads for existing tickets", async () => {
  const request = vi.fn(async (path: URL | string) => {
    const url = new URL(path, "https://handlefast.example");
    if (url.pathname.endsWith("/profile"))
      return Response.json({ emailAddress: "team.shop@gmail.com" });
    if (url.pathname.endsWith("/threads/missing")) return new Response(null, { status: 404 });
    if (url.pathname.endsWith("/threads/existing"))
      return Response.json({ messages: [{ id: "reply" }] });
    if (url.pathname.endsWith("/messages/reply")) return Response.json({ raw: btoa("Reply") });
    expect(url.pathname).toBe("/api/takeout");
    expect(url.searchParams.get("thread")).toBe("existing");
    return Response.json({ result: "imported" });
  });
  vi.stubGlobal("fetch", request);
  const result = await importGmailHistory({
    token: "synthetic-token",
    address: "shop@example.com",
    mailbox: "team.shop@gmail.com",
    shopId: "shop",
    signal: new AbortController().signal,
    report: vi.fn(),
    threadIds: ["missing", "existing", "existing"],
  });
  expect(result).toEqual({ imported: 1, duplicate: 0, skipped: 1 });
  expect(request).toHaveBeenCalledTimes(5);
});
