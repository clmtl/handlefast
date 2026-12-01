import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { MAX_EMAIL_BYTES } from "../../convex/lib/emailPolicy";
import { receiveSesEmail } from "../../src/lib/ses-inbound";

const s3 = new S3Client({});
const settings = {
  bucket: process.env.EMAIL_BUCKET,
  receivingDomains: process.env.RECEIVING_DOMAINS.split(","),
  canonicalDomain: process.env.CANONICAL_DOMAIN,
  production: {
    site: process.env.CONVEX_PRODUCTION_SITE,
    secret: process.env.CONVEX_PRODUCTION_SECRET,
  },
  staging: {
    site: process.env.CONVEX_STAGING_SITE,
    secret: process.env.CONVEX_STAGING_SECRET,
  },
};

export async function handler(event) {
  const failures = [];
  for (const record of event.Records) {
    try {
      const results = await receiveSesEmail(JSON.parse(record.body), settings, readEmail);
      console.info("SES receipt processing", { queueMessageId: record.messageId, results });
    } catch {
      console.warn("SES receipt will retry", { queueMessageId: record.messageId });
      failures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures: failures };
}

async function readEmail(key) {
  const { Body, ContentLength } = await s3.send(
    new GetObjectCommand({ Bucket: settings.bucket, Key: key }),
  );
  if (!Body || !ContentLength) throw new Error("SES email object is empty");
  if (ContentLength > MAX_EMAIL_BYTES) {
    Body.destroy();
    return null;
  }
  const bytes = await Body.transformToByteArray();
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}
