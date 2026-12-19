import * as Sentry from "@sentry/cloudflare";
import handler from "@tanstack/react-start/server-entry";
import { uploadIncomingEmail } from "./lib/email-upload";

const workerHandler = {
  fetch(request: Request) {
    const url = new URL(request.url);
    if (url.hostname === "handlefast.io") {
      url.protocol = "https:";
      url.hostname = "app.handlefast.io";
      url.port = "";
      return Response.redirect(url.href, 307);
    }
    return handler.fetch(request);
  },
  async email(message, env) {
    await uploadIncomingEmail(message, env);
  },
} satisfies ExportedHandler<Env>;

export default Sentry.withSentry(
  (env: Env) => ({
    dsn: env.SENTRY_DSN,
    sendDefaultPii: false,
    tracesSampleRate: getServerTraceSampleRate(env),
  }),
  workerHandler,
);

function getServerTraceSampleRate(env: Env) {
  const configuredRate = Number(env.SENTRY_TRACES_SAMPLE_RATE);

  if (Number.isFinite(configuredRate) && configuredRate >= 0 && configuredRate <= 1) {
    return configuredRate;
  }

  return 0.1;
}
