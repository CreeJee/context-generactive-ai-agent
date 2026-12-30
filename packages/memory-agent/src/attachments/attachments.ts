import {
  Array as EffectArray,
  HashMap,
  Iterable,
  Option,
  DateTime,
  Clock,
  Semaphore,
  Fiber,
  Scope,
  SynchronizedRef,
} from "effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Context, Effect, FileSystem, Layer, Path, Schema } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { Hex } from "effect/encoding";
import { SqlClient, SqlSchema } from "effect/sql";
import { StorageFolder } from "../settings/storage-folder.ts";
import { requireRuntime } from "../runtime/resources.ts";
import { Attachment, AttachmentMimeType } from "./contracts.ts";

/** Largest image accepted for upload. */
export const maxAttachmentBytes = 20 * 1024 * 1024;

export { Attachment, AttachmentMimeType };

export class AttachmentRejected extends Schema.TaggedError<
  AttachmentRejected,
  { readonly brand: unique symbol }
>()("AttachmentRejected", {
  reason: Schema.Literals(["empty", "too_large", "unsupported_type"]),
}) {}

export class AttachmentStorageFailed extends Schema.TaggedError<
  AttachmentStorageFailed,
  { readonly brand: unique symbol }
>()("AttachmentStorageFailed", {
  operation: Schema.Literals(["save", "purge", "convert"]),
  cause: Schema.Defect(),
}) {}

const startsWith = (bytes: Uint8Array, signature: readonly number[], offset = 0) =>
  signature.every((value, index) => bytes[offset + index] === value);

/** Each image type's signature: bytes it holds at an offset (WebP's RIFF header names it at 8). */
const signatures = {
  "image/png": [[0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]]],
  "image/jpeg": [[0, [0xff, 0xd8, 0xff]]],
  "image/gif": [[0, [0x47, 0x49, 0x46, 0x38]]],
  "image/webp": [
    [0, [0x52, 0x49, 0x46, 0x46]],
    [8, [0x57, 0x45, 0x42, 0x50]],
  ],
} satisfies Record<AttachmentMimeType, ReadonlyArray<readonly [number, readonly number[]]>>;

/** The image type the bytes really are, from their signature; a declared type is not trusted. */
export function sniffImageType(bytes: Uint8Array): AttachmentMimeType | null {
  return Option.getOrNull(
    EffectArray.findFirst(AttachmentMimeType.literals, (type) =>
      signatures[type].every(([offset, signature]) => startsWith(bytes, signature, offset)),
    ),
  );
}

/** Attachment ids are sha256 hex digests; anything else never touches the filesystem. */
const isAttachmentId = (id: string) => /^[0-9a-f]{64}$/.test(id);

/**
 * Longest side of the copy of an image sent to the model. The API scales larger images down to
 * fit within this anyway, so nothing it would have seen is lost.
 */
export const modelImageEdge = 2048;
/** Target ceiling for a model image; adaptive encoding trades detail only when the copy exceeds it. */
export const maxModelImageBytes = 2 * 1024 * 1024;
/** Sharp is memory hungry, so uploads and lazy migration fallbacks share this small process queue. */
const maxConcurrentImageConversions = 2;

/** Largest SVG turned into a picture; a figure is a few KB, anything near this is not a drawing. */
export const maxDrawingBytes = 2 * 1024 * 1024;

/** A stored image as it goes to the model: a smaller WebP copy, or the upload itself. */
export interface ModelImage {
  readonly path: string;
  readonly mimeType: AttachmentMimeType;
}

const extensions = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
} satisfies Record<AttachmentMimeType, string>;

const make = Effect.gen(function* () {
  const conversionScope = yield* Scope.Scope;
  const sql = yield* SqlClient.SqlClient;
  const storage = yield* StorageFolder;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const directory = path.join(storage.path, "attachments");
  yield* fs
    .makeDirectory(directory, { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError((cause) => AttachmentStorageFailed.make({ operation: "save", cause })));

  const selectAttachment = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Attachment,
    execute: (id) => sql`
      SELECT id, mime_type AS "mimeType", bytes, created_at AS "createdAt"
      FROM attachments WHERE id = ${id}`,
  });
  const selectForEntry = SqlSchema.findAll({
    Request: Schema.String,
    Result: Attachment,
    execute: (memoryEntryId) => sql`
      SELECT attachment.id, attachment.mime_type AS "mimeType", attachment.bytes,
        attachment.created_at AS "createdAt"
      FROM memory_entry_attachments link JOIN attachments attachment ON attachment.id = link.attachment_id
      WHERE link.memory_entry_id = ${memoryEntryId} ORDER BY link.position`,
  });
  const selectForEntries = SqlSchema.findAll({
    Request: Schema.fromJsonString(Schema.Array(Schema.String)),
    Result: Schema.Struct({
      memoryEntryId: Schema.String,
      attachments: Schema.fromJsonString(Schema.Array(Attachment)),
    }),
    execute: (memoryEntryIds) => sql`
      SELECT link.memory_entry_id AS "memoryEntryId",
        json_group_array(json_object('id', attachment.id, 'mimeType', attachment.mime_type,
          'bytes', attachment.bytes, 'createdAt', attachment.created_at)
          ORDER BY link.position) AS attachments
      FROM memory_entry_attachments link JOIN attachments attachment ON attachment.id = link.attachment_id
      WHERE link.memory_entry_id IN (SELECT value FROM json_each(${memoryEntryIds}))
      GROUP BY link.memory_entry_id`,
  });
  // The no-op update makes RETURNING give the row already stored, which DO NOTHING would not.
  const storeAttachment = SqlSchema.findOneOption({
    Request: Attachment,
    Result: Attachment,
    execute: (attachment) => sql`
      INSERT INTO attachments
      VALUES (${attachment.id}, ${attachment.mimeType}, ${attachment.bytes}, ${attachment.createdAt})
      ON CONFLICT(id) DO UPDATE SET id = id
      RETURNING id, mime_type AS "mimeType", bytes, created_at AS "createdAt"`,
  });
  // Each id keeps its place in the list as its position, skipped ids included. `WHERE true`
  // keeps SQLite from reading ON CONFLICT as the join's ON.
  const linkStoredIds = SqlSchema.void({
    Request: Schema.Struct({
      memoryEntryId: Schema.String,
      attachmentIds: Schema.fromJsonString(Schema.Array(Schema.String)),
    }),
    execute: ({ memoryEntryId, attachmentIds }) => sql`
      INSERT INTO memory_entry_attachments (memory_entry_id, position, attachment_id)
      SELECT ${memoryEntryId}, carried.key, attachment.id
      FROM json_each(${attachmentIds}) carried
      JOIN attachments attachment ON attachment.id = carried.value
      WHERE true
      ON CONFLICT DO NOTHING`,
  });
  const selectSessionImages = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({ held: Schema.BooleanFromBit }),
    execute: (sessionId) => sql`SELECT EXISTS (
      SELECT 1 FROM memory_entries memory_entry JOIN memory_entry_attachments link ON link.memory_entry_id = memory_entry.id
      WHERE memory_entry.session_id = ${sessionId} AND memory_entry.kind = 'user') AS held`,
  });
  // One statement decides and deletes, so a link added meanwhile keeps its blob.
  const deleteOrphans = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Attachment,
    execute: () => sql`
      DELETE FROM attachments AS attachment
      WHERE NOT EXISTS (
          SELECT 1 FROM memory_entry_attachments link WHERE link.attachment_id = attachment.id)
        AND NOT EXISTS (
          SELECT 1 FROM queued_message_attachments queued WHERE queued.attachment_id = attachment.id)
      RETURNING id, mime_type AS "mimeType", bytes, created_at AS "createdAt"`,
  });

  const fileOf = (attachment: Attachment) =>
    path.join(directory, `${attachment.id}.${extensions[attachment.mimeType]}`);

  const get = (id: string) =>
    isAttachmentId(id) ? Effect.map(selectAttachment(id), Option.getOrNull) : Effect.succeed(null);

  const conversionPermits = yield* Semaphore.make(maxConcurrentImageConversions);

  /**
   * Fits an image into an adaptive WebP budget. A disk marker remembers that conversion brought no
   * benefit. GIFs keep their animation. Concurrent conversions use distinct temporary files and
   * atomically publish the same content-addressed copy.
   */
  const io = <A>(operation: AttachmentStorageFailed["operation"], execute: () => Promise<A>) =>
    Effect.tryPromise({
      try: execute,
      catch: (cause) => AttachmentStorageFailed.make({ operation, cause }),
    });

  const fileIo = <A>(
    operation: AttachmentStorageFailed["operation"],
    effect: Effect.Effect<A, import("effect/PlatformError").PlatformError>,
  ) => effect.pipe(Effect.mapError((cause) => AttachmentStorageFailed.make({ operation, cause })));

  const publish = Effect.fn("Attachments.publish")(function* (
    operation: AttachmentStorageFailed["operation"],
    destination: string,
    bytes: Uint8Array,
  ) {
    const temporary = `${destination}.${yield* random.uuidV4()}.tmp`;
    return yield* Effect.acquireUseRelease(
      Effect.succeed(temporary),
      (temp) =>
        fileIo(operation, fs.writeFile(temp, bytes, { mode: 0o600, flag: "wx" })).pipe(
          Effect.andThen(fileIo(operation, fs.rename(temp, destination))),
        ),
      (temp) => fileIo(operation, fs.remove(temp, { force: true })),
    ).pipe(Effect.uninterruptible);
  });

  const encodeForModel = Effect.fn("Attachments.encodeForModel")(function* (
    attachment: Attachment,
  ): Effect.fn.Return<ModelImage> {
    const upload: ModelImage = { path: fileOf(attachment), mimeType: attachment.mimeType };
    if (attachment.mimeType === "image/gif") return upload;
    // JPEG, not WebP: llama.cpp-based local servers read images with stb_image, which has no
    // WebP decoder.
    const copy = path.join(directory, `${attachment.id}.model.jpg`);
    const noCopy = path.join(directory, `${attachment.id}.model-original`);
    return yield* Effect.gen(function* () {
      // A missing or unreadable file is treated as absent, as before.
      const existingCopy = yield* fs
        .stat(copy)
        .pipe(Effect.catchTag("PlatformError", () => Effect.void));
      if (existingCopy !== undefined && Number(existingCopy.size) <= maxModelImageBytes)
        return { path: copy, mimeType: "image/jpeg" as const };
      if (existingCopy !== undefined) yield* fileIo("convert", fs.remove(copy, { force: true }));
      const original = yield* fs
        .stat(noCopy)
        .pipe(Effect.catchTag("PlatformError", () => Effect.void));
      if (original !== undefined) return upload;
      const encoded = yield* Effect.gen(function* () {
        const sharp = yield* requireRuntime("sharp").pipe(
          Effect.mapError((cause) => AttachmentStorageFailed.make({ operation: "convert", cause })),
        );
        const [first, ...smaller] = [
          { memoryLink: modelImageEdge, quality: 86 },
          { memoryLink: 1600, quality: 78 },
          { memoryLink: 1280, quality: 70 },
          { memoryLink: 1024, quality: 64 },
        ] as const;
        const convert = (attempt: { readonly memoryLink: number; readonly quality: number }) =>
          io("convert", () =>
            sharp(upload.path)
              .rotate()
              .resize({
                width: attempt.memoryLink,
                height: attempt.memoryLink,
                fit: "inside",
                withoutEnlargement: true,
              })
              .jpeg({ quality: attempt.quality })
              .toBuffer(),
          );
        // A smaller attempt runs only while the previous one is still too large.
        const initial = yield* convert(first);
        return yield* Effect.reduce(
          smaller,
          () => initial,
          (candidate, attempt) =>
            candidate.length <= maxModelImageBytes ? Effect.succeed(candidate) : convert(attempt),
        );
      }).pipe(conversionPermits.withPermits(1));
      if (encoded.length >= attachment.bytes) {
        yield* fileIo("convert", fs.writeFileString(noCopy, "", { mode: 0o600 }));
        return upload;
      }
      yield* publish("convert", copy, encoded);
      return { path: copy, mimeType: "image/jpeg" as const };
    }).pipe(
      // Any conversion failure sends the original; the tag is logged, never paths or Sharp's text.
      Effect.catchTag("AttachmentStorageFailed", (error) =>
        Effect.as(
          Effect.logWarning("attachment_conversion_failed", { operation: error.operation }),
          upload,
        ),
      ),
    );
  });

  // The service owns native Sharp and filesystem work until it ends. These SDK operations
  // cannot be aborted safely midway through publishing their files.
  const conversions = yield* SynchronizedRef.make(HashMap.empty<string, Fiber.Fiber<ModelImage>>());
  const conversionFor = Effect.fn("Attachments.conversionFor")(function* (attachment: Attachment) {
    return yield* SynchronizedRef.modifyEffect(conversions, (running) =>
      Option.match(HashMap.get(running, attachment.id), {
        onSome: (fiber) => Effect.succeed([fiber, running] as const),
        onNone: () =>
          Effect.forkIn(
            encodeForModel(attachment).pipe(
              Effect.uninterruptible,
              // Waits for the lock, so it runs after the conversion was stored.
              Effect.ensuring(SynchronizedRef.update(conversions, HashMap.remove(attachment.id))),
            ),
            conversionScope,
            { startImmediately: true },
          ).pipe(
            Effect.map((fiber) => [fiber, HashMap.set(running, attachment.id, fiber)] as const),
          ),
      }),
    );
  });
  const forModel = (attachment: Attachment) =>
    Effect.flatMap(conversionFor(attachment), Fiber.join);
  const dataUrl = (image: ModelImage) =>
    fileIo("convert", fs.readFile(image.path)).pipe(
      Effect.map(
        (bytes) => `data:${image.mimeType};base64,${Buffer.from(bytes).toString("base64")}`,
      ),
    );

  /**
   * Stores an image by content hash (storing the same image twice keeps one copy). The type comes
   * from the bytes, never from whoever supplied them.
   */
  const save = (bytes: Uint8Array) =>
    Effect.gen(function* () {
      yield* Effect.when(
        Effect.fail(AttachmentRejected.make({ reason: "empty" })),
        Effect.succeed(bytes.length === 0),
      );
      yield* Effect.when(
        Effect.fail(AttachmentRejected.make({ reason: "too_large" })),
        Effect.succeed(bytes.length > maxAttachmentBytes),
      );
      const mimeType = yield* Effect.fromOption(Option.fromNullishOr(sniffImageType(bytes)), () =>
        AttachmentRejected.make({ reason: "unsupported_type" }),
      );

      const attachment: Attachment = {
        id: Hex.encode(yield* digest.digest(Digest.sha256, bytes)),
        mimeType,
        bytes: bytes.length,
        createdAt: DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)),
      };
      const path = fileOf(attachment);
      const existing = yield* fs
        .stat(path)
        .pipe(Effect.catchTag("PlatformError", () => Effect.void));
      if (existing === undefined || Number(existing.size) !== bytes.length)
        yield* publish("save", path, bytes);
      const stored = Option.getOrElse(yield* storeAttachment(attachment), () => attachment);
      // Start eagerly without retaining the upload request buffer while Sharp waits in the queue.
      // An immediate chat call joins this same in-flight conversion through forModel.
      yield* conversionFor(stored);
      return stored;
    });

  /**
   * Renders an SVG to PNG and stores the picture: what a drawing looked like when it was written.
   *
   * The SVG is handed to the renderer as bytes, never as a path, and that is what keeps this safe.
   * With no base location, librsvg refuses every external reference — `file://` URLs, absolute and
   * relative paths, remote URLs — so an SVG that points at a local file cannot copy it into the
   * picture. Given a path, it would resolve references next to it. Scripts in an SVG never run
   * while rasterising, and the SVG itself is never served from this engine's origin.
   */
  const saveDrawing = (svg: Uint8Array) =>
    Effect.gen(function* () {
      yield* Effect.when(
        Effect.fail(AttachmentRejected.make({ reason: "empty" })),
        Effect.succeed(svg.length === 0),
      );
      yield* Effect.when(
        Effect.fail(AttachmentRejected.make({ reason: "too_large" })),
        Effect.succeed(svg.length > maxDrawingBytes),
      );
      const sharp = yield* requireRuntime("sharp").pipe(
        Effect.mapError(() => AttachmentRejected.make({ reason: "unsupported_type" })),
      );
      const png = yield* Effect.tryPromise({
        try: () =>
          sharp(Buffer.from(svg), { density: 144 })
            .resize({
              width: modelImageEdge,
              height: modelImageEdge,
              fit: "inside",
              withoutEnlargement: true,
            })
            .png()
            .toBuffer(),
        catch: () => AttachmentRejected.make({ reason: "unsupported_type" }),
      });
      return yield* save(png);
    });

  return {
    save,
    saveDrawing,
    get,

    /** Absolute path of a stored image as uploaded. */
    pathOf: fileOf,

    read: (attachment: Attachment) =>
      fs.readFile(fileOf(attachment)).pipe(Effect.map((bytes) => Buffer.from(bytes))),

    /** Model derivative, eagerly made on upload with a lazy fallback for pre-existing files. */
    forModel,

    /** `data:` URL of an image file, for replaying earlier messages to the model. */
    dataUrl,

    /** Records the images a message carried, in order. */
    link: (memoryEntryId: string, attachments: readonly Attachment[]) =>
      EffectArray.match(attachments, {
        onEmpty: () => Effect.void,
        onNonEmpty: (carried) =>
          Effect.asVoid(sql`
            INSERT INTO memory_entry_attachments ${sql.insert(
              EffectArray.map(carried, (attachment, position) => ({
                memory_entry_id: memoryEntryId,
                position,
                attachment_id: attachment.id,
              })),
            )}
            ON CONFLICT DO NOTHING`),
      }),

    /**
     * Ties stored pictures to the memory entry that records the result naming them, so cleanup keeps them.
     * An id whose picture is already gone is skipped: the insert reads from `attachments`.
     */
    linkStored: (memoryEntryId: string, attachmentIds: readonly string[]) =>
      linkStoredIds({ memoryEntryId, attachmentIds }),

    forEntry: (memoryEntryId: string) => selectForEntry(memoryEntryId),

    /** The images each of these messages carried, in order; a message with none is left out. */
    forEntries: (memoryEntryIds: readonly string[]) =>
      Effect.map(selectForEntries(memoryEntryIds), (rows) =>
        HashMap.fromIterable(
          Iterable.map(rows, (row) => [row.memoryEntryId, row.attachments] as const),
        ),
      ),

    /** Whether a user message of the session carried an image. */
    inSession: (sessionId: string) =>
      Effect.map(selectSessionImages(sessionId), ({ held }) => held),

    /** Removes content-addressed blobs only after their last message reference is gone. */
    purgeOrphans: Effect.gen(function* () {
      const orphaned = yield* deleteOrphans();
      yield* Effect.forEach(
        orphaned,
        (attachment) =>
          Effect.forEach(
            [
              fileOf(attachment),
              path.join(directory, `${attachment.id}.model.jpg`),
              // The WebP copy older releases wrote, removed with the rest.
              path.join(directory, `${attachment.id}.model.webp`),
              path.join(directory, `${attachment.id}.model-original`),
            ],
            (path) => fileIo("purge", fs.remove(path, { force: true })),
            { concurrency: 3, discard: true },
          ),
        { discard: true, concurrency: 1 },
      );
      return orphaned.length;
    }),
  };
});

export type AttachmentsApi = Effect.Success<typeof make>;

/** Images uploaded into conversations. Kept like the rest of the evidence: never expired. */
export class Attachments extends Context.Service<Attachments, AttachmentsApi>()(
  "memory-agent/attachments/attachments",
) {
  static readonly layer = Layer.effect(Attachments, make).pipe(
    Layer.provide(Layer.mergeAll(NodeCrypto.layer, NodeFileSystem.layer, NodePath.layer)),
  );
}
