import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { env, isR2Configured } from "./env";

let client: S3Client | null = null;

function r2(): S3Client {
  if (!isR2Configured()) {
    throw new Error("R2 is not configured (R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY).");
  }
  if (!client) {
    client = new S3Client({
      region: "auto",
      endpoint: `https://${env.r2AccountId}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: env.r2AccessKeyId,
        secretAccessKey: env.r2SecretAccessKey,
      },
    });
  }
  return client;
}

export async function presignPut(key: string, contentType = "audio/wav", expiresIn = 900): Promise<string> {
  const cmd = new PutObjectCommand({ Bucket: env.r2Bucket, Key: key, ContentType: contentType });
  return getSignedUrl(r2(), cmd, { expiresIn });
}

export async function presignGet(key: string, expiresIn = 3600): Promise<string> {
  const cmd = new GetObjectCommand({ Bucket: env.r2Bucket, Key: key });
  return getSignedUrl(r2(), cmd, { expiresIn });
}

/** 결과 오브젝트 크기(바이트) — 없으면 null */
export async function headObject(key: string): Promise<number | null> {
  try {
    const res = await r2().send(new HeadObjectCommand({ Bucket: env.r2Bucket, Key: key }));
    const len = Number(res.ContentLength ?? 0);
    return Number.isFinite(len) ? len : 0;
  } catch {
    return null;
  }
}

/** 파일 앞부분 range GET — WAV 헤더 검사용 */
export async function readObjectPrefix(key: string, bytes = 64): Promise<Uint8Array | null> {
  try {
    const res = await r2().send(
      new GetObjectCommand({ Bucket: env.r2Bucket, Key: key, Range: `bytes=0-${bytes - 1}` }),
    );
    const body = res.Body as { transformToByteArray?: () => Promise<Uint8Array> } | undefined;
    if (!body?.transformToByteArray) return null;
    return await body.transformToByteArray();
  } catch {
    return null;
  }
}

const safeName = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/[^\w.\-가-힣]+/g, "-")
    .replace(/-+/g, "-")
    .slice(-80);

export function monthKst(now = new Date()): string {
  const k = new Date(now.getTime() + 9 * 3600 * 1000);
  return `${k.getUTCFullYear()}-${String(k.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function buildInputKey(userId: string, jobId: string, filename: string): string {
  const m = monthKst().replace("-", "");
  return `ai-mixmaster/${userId}/${m}/${jobId}-${safeName(filename)}`;
}

export function buildResultKey(userId: string, jobId: string, bitDepth: number, sampleRate: number): string {
  const m = monthKst().replace("-", "");
  return `ai-mixmaster/${userId}/${m}/${jobId}-out-${bitDepth}bit-${Math.round(sampleRate / 1000)}k.wav`;
}
