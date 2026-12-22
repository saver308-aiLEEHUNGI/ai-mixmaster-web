import {
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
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

/** Content-Disposition 헤더 값 — ASCII 파일명 + RFC 5987 UTF-8 파일명 */
function attachmentDisposition(filename: string): string {
  const clean = filename.replace(/[\r\n"\\/]/g, "_").slice(0, 200) || "download.wav";
  const ascii = clean.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}

/**
 * GET presigned URL.
 *   · downloadName 을 주면 ResponseContentDisposition(attachment; filename=…)이 붙어
 *     브라우저가 재생 대신 지정한 파일명으로 저장한다 (⑧).
 *   · downloadName 이 없으면 미리듣기용(inline) 링크다.
 */
export async function presignGet(key: string, expiresIn = 3600, downloadName?: string): Promise<string> {
  const cmd = new GetObjectCommand({
    Bucket: env.r2Bucket,
    Key: key,
    ...(downloadName ? { ResponseContentDisposition: attachmentDisposition(downloadName) } : {}),
  });
  return getSignedUrl(r2(), cmd, { expiresIn });
}

export interface HeadObjectInfo {
  size: number;
  /** R2 ETag — 따옴표와 multipart 접미사(-N)를 뗀 MD5/해시 값. 없으면 null */
  etag: string | null;
}

/** 오브젝트 크기 + ETag — 없으면 null */
export async function headObjectInfo(key: string): Promise<HeadObjectInfo | null> {
  try {
    const res = await r2().send(new HeadObjectCommand({ Bucket: env.r2Bucket, Key: key }));
    const len = Number(res.ContentLength ?? 0);
    const raw = res.ETag ? String(res.ETag) : "";
    const etag = raw ? raw.replace(/"/g, "").replace(/-\d+$/, "").toLowerCase() : null;
    return { size: Number.isFinite(len) ? len : 0, etag: etag && /^[0-9a-f]{8,64}$/.test(etag) ? etag : null };
  } catch {
    return null;
  }
}

/**
 * 업로드 원본을 서버 전용 키로 복사한다. 브라우저는 이 키의 PUT 주소를 받은 적이 없어
 * 검사 뒤에 파일을 바꿔치기할 수 없다. 확인한 ETag 와 다르면 복사가 실패한다.
 */
export async function copyObjectIfMatch(from: string, to: string, etag: string): Promise<void> {
  const source = `${env.r2Bucket}/${from}`.split("/").map(encodeURIComponent).join("/");
  await r2().send(
    new CopyObjectCommand({ Bucket: env.r2Bucket, Key: to, CopySource: source, CopySourceIfMatch: `"${etag}"` }),
  );
}

/** 결과 오브젝트 크기(바이트) — 없으면 null */
export async function headObject(key: string): Promise<number | null> {
  const info = await headObjectInfo(key);
  return info === null ? null : info.size;
}

/** 오브젝트 하나 삭제 (크기·헤더 검증 실패한 업로드 정리) */
export async function deleteObject(key: string): Promise<void> {
  try {
    await r2().send(new DeleteObjectCommand({ Bucket: env.r2Bucket, Key: key }));
  } catch {
    /* 이미 없거나 삭제 실패 — 호출부의 거절 응답은 그대로 진행한다 */
  }
}

/**
 * 접두어 아래 오브젝트 전부 삭제 (계정 탈퇴 시 ai-mixmaster/{userId}/ 정리).
 * 1000개씩 나눠 지운다. 반환값은 삭제 요청한 개수.
 */
export async function deletePrefix(prefix: string): Promise<number> {
  let deleted = 0;
  let token: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const list = await r2().send(
      new ListObjectsV2Command({ Bucket: env.r2Bucket, Prefix: prefix, MaxKeys: 1000, ContinuationToken: token }),
    );
    const keys = (list.Contents ?? []).map((o) => o.Key).filter((k): k is string => Boolean(k));
    if (keys.length > 0) {
      await r2().send(
        new DeleteObjectsCommand({
          Bucket: env.r2Bucket,
          Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
        }),
      );
      deleted += keys.length;
    }
    if (!list.IsTruncated) break;
    token = list.NextContinuationToken;
  }
  return deleted;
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
