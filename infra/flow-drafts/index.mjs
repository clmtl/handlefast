import { launch } from "@cloudflare/playwright";

const origin = "https://app.flowpallet.com";
const holdReason =
  "Please hold automatic cancellation while we consult the customer. No substitution, cancellation, refund or additional charge is authorized.";
async function submit(page, job) {
  const { ticket, domain, name, kind, address } = job;
  const path = "/after-sale-detail/edit/" + ticket;
  if (page.url() !== origin + path) throw Error();
  const row = async (text) =>
    page.getByRole("row", { name: text, exact: true }).waitFor({ state: "visible", timeout: 6000 });
  await row("Order : " + name);
  await row("StoreUrl : " + domain);
  await row("After Sale : In process");
  const review = page.getByRole("navigation", { name: "Drafts to review" });
  await review.waitFor({ state: "visible" });
  if ((await review.getByRole("button", { name: "Edit draft" }).count()) !== 1) throw Error();
  const group = page.getByRole("group", {
    name: kind === "onHold" ? "On hold draft" : "Change Address draft",
    exact: true,
  });
  const field = (k) => group.getByRole("textbox", { name: k, exact: true });
  if (kind === "onHold") {
    await field("Reason (optional)").fill(holdReason);
    if ((await field("Reason (optional)").inputValue()) !== holdReason) throw Error();
  } else {
    const a = address;
    if (!/^\+[1-9]\d{7,14}$/.test(a.phone)) throw Error();
    for (const [key, value] of Object.entries({
      Consignee: a.consignee,
      Address: a.address1,
      City: a.city,
      Country: a.country,
      Postcode: a.postcode,
    }))
      await row(key + " : " + value);
    await group.getByText(a.country, { exact: true }).waitFor({ state: "visible" });
    const fields = {
      Consignee: a.consignee,
      City: a.city,
      "Address 1": a.address1,
      "Address 2": a.address2,
      State: a.state,
      Postcode: a.postcode,
      Company: a.company,
      Phone: a.phone,
      Email: a.email,
    };
    for (const [key, value] of Object.entries(fields)) {
      const input = field(key),
        before = await input.inputValue();
      if (before && before !== value) throw Error();
      if (!before && value) await input.fill(value);
    }
    for (const [key, value] of Object.entries(fields))
      if ((await field(key).inputValue()) !== value) throw Error();
  }
  if (page.url() !== origin + path || Date.now() > job.until) throw Error();
  await group.getByRole("button", { name: "Submit", exact: true }).click();
  await group.waitFor({ state: "detached" });
  await page.getByText("Pending Confirmation", { exact: true }).waitFor({ state: "visible" });
}
export default {
  async fetch(request, env) {
    const answer = (state) =>
      Response.json({ state }, { headers: { "Cache-Control": "no-store" } });
    if (
      !env.ACCESS ||
      request.method !== "POST" ||
      request.headers.get("Authorization") !== "Bearer " + env.ACCESS
    )
      return new Response(null, { status: 403 });
    let browser;
    try {
      const job = await request.json();
      const credentials =
        job.scope === "personal" ? env.PERSONAL : job.scope === "company" ? env.COMPANY : null;
      if (job.check) return answer(credentials ? "configured" : "missing");
      if (!job.probe && !credentials) return answer("missing");
      if (
        !job.probe &&
        !job.login &&
        (!/^\d{1,24}$/.test(job.ticket) ||
          !["onHold", "changeAddr"].includes(job.kind) ||
          !Number.isFinite(job.until) ||
          Date.now() > job.until ||
          job.until > Date.now() + 90000)
      )
        return answer("invalid");
      browser = await launch(env.BROWSER);
      const page = await browser.newPage();
      page.setDefaultTimeout(7500);
      await page.goto(origin + "/pallet", { waitUntil: "domcontentloaded", timeout: 15000 });
      await page.getByRole("button", { name: "Login", exact: true }).waitFor();
      if (new URL(page.url()).origin !== origin) throw Error();
      const email = page.locator('input[type="email"],input[placeholder*="email" i]'),
        pass = page.locator('input[type="password"]');
      if ((await email.count()) !== 1 || (await pass.count()) !== 1) return answer("form_changed");
      if (job.probe) return answer("login_ready");
      const user = JSON.parse(credentials);
      if (!user.email || !user.password) throw Error();
      await email.fill(user.email);
      await pass.fill(user.password);
      await page.getByRole("button", { name: "Login", exact: true }).click();
      await page.getByRole("menuitem", { name: /After Sale/ }).waitFor({ timeout: 15000 });
      if (job.login) return answer("authenticated");
      await page.goto(origin + "/after-sale-detail/edit/" + job.ticket, {
        waitUntil: "domcontentloaded",
        timeout: 15000,
      });
      await submit(page, job);
      return answer("submitted");
    } catch {
      return answer("review");
    } finally {
      if (browser) await browser.close().catch(() => {});
    }
  },
};
