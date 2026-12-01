import { uploadRawEmail } from "./incoming-email-upload";

type Destination = { site: string; secret: string };
type Settings = {
  bucket: string;
  receivingDomains: string[];
  canonicalDomain: string;
  production: Destination;
  staging: Destination;
};

export async function receiveSesEmail(
  notice: {
    notificationType?: string;
    receipt?: {
      action?: { type?: string; bucketName?: string; objectKey?: string };
      recipients?: unknown;
      virusVerdict?: { status?: string };
    };
    mail?: { source?: string };
  },
  settings: Settings,
  readEmail: (key: string) => Promise<ArrayBuffer | null>,
) {
  const receipt = notice.receipt;
  const action = receipt?.action;
  if (
    notice.notificationType !== "Received" ||
    action?.type !== "S3" ||
    action.bucketName !== settings.bucket
  )
    throw new Error("Invalid SES receipt metadata");
  // SES writes this probe when it validates a new S3 receipt action.
  if (action.objectKey === "AMAZON_SES_SETUP_NOTIFICATION") return ["setup"];
  if (
    !action.objectKey ||
    !/^[a-z0-9]+$/i.test(action.objectKey) ||
    !Array.isArray(receipt?.recipients) ||
    typeof notice.mail?.source !== "string"
  )
    throw new Error("Invalid SES receipt metadata");
  if (receipt.virusVerdict?.status !== "PASS") return ["quarantined"];

  const recipients = new Set<string>();
  for (const address of receipt.recipients) {
    if (typeof address !== "string") continue;
    const match = /^(hf_(?:prod_)?[a-z0-9._+-]+)@([^@]+)$/.exec(address.toLowerCase());
    if (match && settings.receivingDomains.includes(match[2]))
      recipients.add(`${match[1]}@${settings.canonicalDomain}`);
  }
  if (!recipients.size) return ["unrouted"];
  const raw = await readEmail(action.objectKey);
  if (!raw) return ["oversize"];
  const envelopeFrom = notice.mail.source;
  return Promise.all(
    [...recipients].map((recipient) =>
      uploadRawEmail(
        {
          ...(recipient.startsWith("hf_prod_") ? settings.production : settings.staging),
          path: "/webhooks/amazon-ses/email-routing",
        },
        raw,
        envelopeFrom,
        recipient,
      ),
    ),
  );
}
