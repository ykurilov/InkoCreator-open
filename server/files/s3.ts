import { createReadStream } from "node:fs";
import { rm } from "node:fs/promises";
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { mimeOfKey, type ByteRange, type FileStorage } from "./storage.ts";

export type S3Settings = { endpoint: string; region: string; bucket: string; accessKeyId: string; secretAccessKey: string; prefix?: string };

const PART_SIZE = 8 * 1024 * 1024;
const PART_QUEUE = 4;
const MAX_SOCKETS = 256;

export function createS3Client(settings: S3Settings): S3Client {
  return new S3Client({
    endpoint: settings.endpoint,
    region: settings.region,
    credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey },
    forcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    requestHandler: { connectionTimeout: 5_000, httpsAgent: { keepAlive: true, maxSockets: MAX_SOCKETS } },
  });
}

type S3Error = { name?: string; $metadata?: { httpStatusCode?: number } };
const statusOf = (e: unknown) => (e as S3Error).$metadata?.httpStatusCode;
const isMissing = (e: unknown) => statusOf(e) === 404 || ["NoSuchKey", "NotFound"].includes((e as S3Error).name ?? "");
const isUnsatisfiable = (e: unknown) => statusOf(e) === 416 || (e as S3Error).name === "InvalidRange";
const rangeHeader = (r: ByteRange) => ("suffix" in r ? `bytes=-${r.suffix}` : `bytes=${r.start}-${r.end ?? ""}`);

function parseContentRange(value: string | undefined) {
  const m = value ? /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value) : null;
  return m ? { start: Number(m[1]), end: Number(m[2]), size: Number(m[3]) } : null;
}

export function createS3Storage(settings: S3Settings, client: S3Client = createS3Client(settings)): FileStorage {
  const Bucket = settings.bucket;
  const prefix = settings.prefix ?? "";
  const objectKey = (key: string) => {
    if (!key || key.startsWith("/") || key.split("/").includes("..")) throw new Error(`недопустимый ключ файла: ${key}`);
    return prefix + key;
  };
  const storage: FileStorage = {
    async put(key, data, mime) {
      await client.send(new PutObjectCommand({ Bucket, Key: objectKey(key), Body: data, ContentType: mime, ContentLength: data.length }));
    },
    async putFile(key, sourcePath, mime) {
      await uploadFile(client, Bucket, objectKey(key), sourcePath, mime);
      await rm(sourcePath, { force: true });
    },
    async get(key) {
      try {
        const out = await client.send(new GetObjectCommand({ Bucket, Key: objectKey(key) }));
        return { data: Buffer.from(await out.Body!.transformToByteArray()), mime: mimeOfKey(key) };
      } catch (e) { if (isMissing(e)) return null; throw e; }
    },
    async stat(key) {
      try {
        const out = await client.send(new HeadObjectCommand({ Bucket, Key: objectKey(key) }));
        return { size: out.ContentLength ?? 0, mime: mimeOfKey(key) };
      } catch (e) { if (isMissing(e)) return null; throw e; }
    },
    async open(key, range) {
      if (range && "suffix" in range && range.suffix === 0) {
        const info = await storage.stat(key);
        return info && { unsatisfiable: true, size: info.size };
      }
      try {
        const out = await client.send(new GetObjectCommand({ Bucket, Key: objectKey(key), ...(range && { Range: rangeHeader(range) }) }));
        const body = out.Body!.transformToWebStream() as ReadableStream<Uint8Array>;
        const part = parseContentRange(out.ContentRange);
        return part ? { body, size: part.size, mime: mimeOfKey(key), range: { start: part.start, end: part.end } } : { body, size: out.ContentLength ?? 0, mime: mimeOfKey(key) };
      } catch (e) {
        if (isMissing(e)) return null;
        if (!isUnsatisfiable(e)) throw e;
        const info = await storage.stat(key);
        return info && { unsatisfiable: true, size: info.size };
      }
    },
    async delete(key) {
      await client.send(new DeleteObjectCommand({ Bucket, Key: objectKey(key) }));
    },
  };
  return storage;
}

export async function uploadFile(client: S3Client, bucket: string, key: string, sourcePath: string, mime: string): Promise<void> {
  await new Upload({ client, params: { Bucket: bucket, Key: key, Body: createReadStream(sourcePath), ContentType: mime }, partSize: PART_SIZE, queueSize: PART_QUEUE, leavePartsOnError: false }).done();
}

export async function listS3Objects(client: S3Client, bucket: string, prefix: string): Promise<Map<string, number>> {
  const objects = new Map<string, number>();
  let ContinuationToken: string | undefined;
  do {
    const page = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken }));
    for (const item of page.Contents ?? []) if (item.Key) objects.set(item.Key, item.Size ?? 0);
    ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (ContinuationToken);
  return objects;
}
