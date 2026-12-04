import "server-only";

import { createHash, randomUUID } from "node:crypto";
import type { AgentName } from "@/lib/agent-context";
import { detectDeliveryCandidate } from "@/lib/anthropic-attachments";
import { inspectKeepsakeMedia, MAX_KEEPSAKE_BYTES, previewKeepsakeMedia, type KeepsakeMedia } from "@/lib/tools/keepsake-media";
import { getOutpostEmbeddedImage } from "@/lib/tools/outpost";
import { assertToolAllowed } from "@/lib/capability-profile";
import { keepsakeChatCopiesFromContent, type KeepsakeChatCopy } from "@/lib/source-materials-shared";
import { getSupabaseAdmin } from "@/lib/supabase";
import { MAX_TIMED_MEDIA_BYTES } from "@/lib/tools/media-decoder";
import { MAX_LRC_BYTES } from "@/lib/tools/media-transcript-cues";
import { musicFormat, previewMusic, type MusicFormat } from "@/lib/tools/music-preview";
import { fetchPublicMedia } from "@/lib/tools/public-media-fetch";
import { getPermittedSourceMaterial } from "@/lib/tools/source-materials";
import type { ToolExecutionContext, ToolResultContentBlock } from "@/lib/tools/types";
import { isMp4Source, previewVideoFrames } from "@/lib/tools/video-preview";

const BUCKET = "keepsakes";
const PUBLIC_IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif", "image/tiff"];
type TimedMediaFormat = "mp4" | MusicFormat;
const ASSET_FIELDS = [
  "id", "owner_principal_id", "creator_principal_id", "storage_path", "original_filename",
  "mime_type", "size_bytes", "width", "height", "page_count", "content_sha256", "source_material_id", "source_key",
  "provenance", "caption", "description", "memory_note", "shelf", "tags", "status",
  "created_at", "updated_at", "saved_at", "archived_at"
].join(", ");

type Shelf = "near_term" | "keepsakes";
type Asset = {
  id: string;
  owner_principal_id: string;
  creator_principal_id: string;
  storage_path: string;
  original_filename: string | null;
  mime_type: KeepsakeMedia["mime"];
  size_bytes: number;
  width: number | null;
  height: number | null;
  page_count: number | null;
  content_sha256: string;
  source_material_id: string | null;
  source_key: string;
  provenance: Record<string, unknown>;
  caption: string;
  description: string;
  memory_note: string;
  shelf: Shelf;
  tags: string[];
  status: "copying" | "active" | "archived" | "deleting";
  created_at: string;
  updated_at: string;
  saved_at: string | null;
  archived_at: string | null;
};

type Database = ReturnType<typeof getSupabaseAdmin>;

type MediaSource = {
  media: KeepsakeMedia;
  sourceId: string | null;
  sourceKey: string;
  originalFilename: string | null;
  provenance: Record<string, unknown>;
};

export async function saveKeepsakeImage(agent: AgentName, input: unknown) {
  const args = objectInput(input);
  const source = await loadSourceMedia(agent, args);
  if (source.media.width === null) {
    throw new Error("Choose a source image, or use keepsake_save_media for a document or text file.");
  }
  return saveKeepsake(agent, args, source);
}

export async function saveKeepsakeMedia(agent: AgentName, input: unknown) {
  const args = objectInput(input);
  return saveKeepsake(agent, args, await loadSourceMedia(agent, args));
}

export async function openSourceMedia(agent: AgentName, input: unknown) {
  const args = objectInput(input);
  const source = await loadAuthorizedSource(agent, args, "preview");
  const context = { source_material_id: source.sourceId, source: source.provenance };
  if (source.timedMedia) {
    return previewTimedMedia(agent, source.bytes, source.timedMedia, context, args);
  }
  if (args.lyrics_source_material_id !== undefined) {
    throw new Error("A timed lyrics file can be paired with an MP3 or WAV preview.");
  }
  const media = await inspectKeepsakeMedia(source.bytes, source.mime, source.originalFilename ?? "");
  return previewKeepsakeMedia(media, { ...context, mime: media.mime }, args);
}

export async function openWebMedia(agent: AgentName, input: unknown) {
  const args = objectInput(input);
  const source = await fetchPublicMedia(args.url, {
    kind: "media file", accept: "audio/*,video/mp4,application/octet-stream", maxBytes: MAX_TIMED_MEDIA_BYTES,
    supports: (mime, url) => Boolean(timedMediaFormat(mime, url.pathname))
  });
  const format = timedMediaFormat(source.mime, new URL(source.url).pathname);
  if (!format) throw new Error("Use a direct HTTPS link to an MP3, WAV, or MP4 file.");
  const context = { source: { kind: "media_url", url: source.url, original_sha256: sha256(source.bytes) } };
  return previewTimedMedia(agent, source.bytes, format, context, args);
}

async function previewTimedMedia(
  agent: AgentName, bytes: Buffer, format: TimedMediaFormat, context: Record<string, unknown>, args: Record<string, unknown>
) {
  const lyricsId = args.lyrics_source_material_id;
  if (format === "mp4") {
    if (lyricsId !== undefined) throw new Error("A timed lyrics file can be paired with an MP3 or WAV preview.");
    return previewVideoFrames(bytes, context, args);
  }
  const lyrics = lyricsId === undefined ? undefined : await loadAuthorizedSource(
    agent, { source_material_id: uuid(lyricsId, "lyrics_source_material_id") }, "lyrics"
  );
  return previewMusic(bytes, format, context, args, lyrics);
}

function timedMediaFormat(mime: string, filename: string): TimedMediaFormat | null {
  return isMp4Source(mime, filename) ? "mp4" : musicFormat(mime, filename);
}

export async function previewExternalKeepsakeImage(agent: AgentName, input: unknown) {
  const args = objectInput(input);
  const source = await loadExternalImage(agent, args);
  return previewKeepsakeMedia(source.media, { source: source.provenance,
    preview_sha256: source.provenance.original_sha256,
    action: "Viewing does not save the image. If you deliberately keep it, pass preview_sha256 to keepsake_save_external_image."
  }, args);
}

export async function saveExternalKeepsakeImage(agent: AgentName, input: unknown) {
  const args = objectInput(input);
  const expected = typeof args.preview_sha256 === "string" && /^[0-9a-f]{64}$/.test(args.preview_sha256)
    ? args.preview_sha256 : null;
  if (!expected) {
    throw new Error("Preview the image first and use its checksum to approve the exact bytes.");
  }
  const source = await loadExternalImage(agent, args);
  if (source.provenance.original_sha256 !== expected) {
    throw new Error("The source image changed after preview. Inspect it again before saving.");
  }
  return saveKeepsake(agent, args, source);
}

async function loadSourceMedia(agent: AgentName, args: Record<string, unknown>): Promise<MediaSource> {
  const { bytes, mime, sourceId, sourceKey, originalFilename, provenance } = await loadAuthorizedSource(agent, args);
  return {
    sourceId, sourceKey, originalFilename, provenance,
    media: await inspectKeepsakeMedia(bytes, mime, originalFilename ?? "")
  };
}

async function loadAuthorizedSource(
  agent: AgentName, args: Record<string, unknown>, use: "keepsake" | "preview" | "lyrics" = "keepsake"
) {
  const sourceId = uuid(args.source_material_id, "source_material_id");
  const db = getSupabaseAdmin();
  await assertToolAllowed(db, agent, "source_get_material");
  const { material } = await getPermittedSourceMaterial(agent, sourceId);
  const mime = material.mime_type ?? "";
  const originalFilename = sourceText(material.original_filename ?? material.title, 240);
  const filename = originalFilename ?? "";
  const timedMedia = use === "preview" ? timedMediaFormat(mime, filename) : null;
  if (use === "lyrics" && !/\.lrc$/i.test(filename)) {
    throw new Error("Choose a .lrc file for timed lyrics.");
  }
  const maxBytes = timedMedia ? MAX_TIMED_MEDIA_BYTES : use === "lyrics" ? MAX_LRC_BYTES : MAX_KEEPSAKE_BYTES;
  if (typeof material.size_bytes === "number" && material.size_bytes > maxBytes) {
    throw new Error(privateFileSizeLimit(maxBytes));
  }
  const bytes = await readPrivateFile(db, material.bucket, material.storage_path, maxBytes);
  const originalHash = sha256(bytes);
  if (material.content_sha256 && material.content_sha256.toLowerCase() !== originalHash) {
    throw new Error("The source bytes no longer match the stored checksum.");
  }
  return {
    bytes,
    mime,
    timedMedia,
    sourceId,
    sourceKey: `source_material:${sourceId}`,
    originalFilename,
    provenance: {
      kind: "source_material",
      original_sha256: originalHash,
      title: sourceText(material.title, 240),
      description: sourceText(material.description, 1200),
      uploaded_via: sourceText(material.uploaded_via, 80),
      created_by: sourceText(material.created_by, 80),
      uploaded_at: material.created_at,
      conversation_id: material.conversation_id ?? null,
      turn_id: material.turn_id ?? null
    }
  };
}

async function loadExternalImage(agent: AgentName, args: Record<string, unknown>): Promise<MediaSource> {
  const hasPost = args.post_id !== undefined;
  if (hasPost === (args.url !== undefined)) {
    throw new Error("Choose either an HTTPS image URL or an Outpost post id.");
  }
  const db = getSupabaseAdmin();
  await assertToolAllowed(db, agent, "web_fetch_url");
  let sourceUrl = args.url;
  let post: Awaited<ReturnType<typeof getOutpostEmbeddedImage>> | null = null;
  if (hasPost) {
    await assertToolAllowed(db, agent, "outpost_get_post");
    const index = args.image_index === undefined ? 1 : args.image_index;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 1 || index > 8) {
      throw new Error("Choose an Outpost image index from 1 to 8.");
    }
    post = await getOutpostEmbeddedImage(agent, uuid(args.post_id, "post_id"), index);
    sourceUrl = post.url;
  }
  const fetched = await fetchPublicMedia(sourceUrl, {
    kind: "image", accept: PUBLIC_IMAGE_TYPES.join(","), maxBytes: MAX_KEEPSAKE_BYTES,
    supports: (mime) => PUBLIC_IMAGE_TYPES.includes(mime)
  });
  if (detectDeliveryCandidate(fetched.bytes)?.kind === "pdf") {
    throw new Error("This URL returned a document rather than an image.");
  }
  const media = await inspectKeepsakeMedia(fetched.bytes, fetched.mime, "");
  if (media.width === null) {
    throw new Error("This URL did not return a supported image.");
  }
  const hash = sha256(fetched.bytes);
  const address = new URL(fetched.url);
  const kind = post ? "outpost_image" : "image_url";
  return {
    media,
    sourceId: null,
    sourceKey: `${kind}:${sha256(Buffer.from([fetched.url, post?.postId ?? "", hash].join("\n")))}`,
    originalFilename: sourceText(address.pathname.split("/").at(-1) || null, 240),
    provenance: {
      kind,
      title: post ? `Outpost image by ${post.author}` : `Image from ${address.hostname}`,
      url: fetched.url,
      post_id: post?.postId ?? null,
      author: post?.author ?? null,
      original_sha256: hash
    }
  };
}

async function saveKeepsake(agent: AgentName, args: Record<string, unknown>, source: MediaSource) {
  const caption = textField(args.caption, "caption", 240, true);
  const description = textField(args.description, "description", 1600);
  const memoryNote = textField(args.memory_note, "memory_note", 1600);
  const shelf = shelfFor(args.shelf ?? "near_term");
  const tags = tagsFor(args.tags);
  const owner = ownerFor(agent);
  const db = getSupabaseAdmin();
  const { sourceId, sourceKey, originalFilename, provenance, media } = source;
  const { bytes, mime, width, height, pageCount } = media;
  const hash = sha256(bytes);
  let asset = await findAssetBySource(db, owner, sourceKey);
  if (!asset) {
    const id = randomUUID();
    const { data, error } = await db.from("keepsake_assets").upsert({
      id,
      owner_principal_id: owner,
      creator_principal_id: owner,
      storage_path: `${agent}/${id}`,
      original_filename: originalFilename,
      mime_type: mime,
      size_bytes: bytes.byteLength,
      width,
      height,
      page_count: pageCount,
      content_sha256: hash,
      source_material_id: sourceId,
      source_key: sourceKey,
      provenance,
      caption,
      description,
      memory_note: memoryNote,
      shelf,
      tags
    }, { onConflict: "owner_principal_id,source_key", ignoreDuplicates: true })
      .select(ASSET_FIELDS)
      .maybeSingle();
    assertDatabase(error, "Could not reserve the keepsake.");
    asset = data ? data as unknown as Asset : await findAssetBySource(db, owner, sourceKey);
  }
  if (!asset) {
    throw new Error("Could not reserve the keepsake. Retry the save.");
  }
  if (asset.status === "deleting") {
    throw new Error("Finish the confirmed deletion before saving this source again.");
  }
  if (asset.status !== "copying") {
    return JSON.stringify({ outcome: "already_saved", asset: ownerView(asset) });
  }
  if (asset.content_sha256 !== hash) {
    throw new Error("The source no longer matches the pending keepsake checksum.");
  }

  await uploadVerifiedCopy(db, asset.storage_path, bytes, mime, hash);

  const { data, error } = await db.from("keepsake_assets")
    .update({ status: "active", saved_at: new Date().toISOString() })
    .eq("id", asset.id)
    .eq("owner_principal_id", owner)
    .eq("status", "copying")
    .select(ASSET_FIELDS)
    .maybeSingle();
  assertDatabase(error, "The file copy is ready. Retry the save to finish its receipt.");
  const stored = data ? data as unknown as Asset : await findAssetBySource(db, owner, sourceKey);
  if (!stored || stored.status === "copying") {
    throw new Error("The file copy is ready. Retry the save to finish its receipt.");
  }
  return JSON.stringify({
    outcome: data ? "saved" : "already_saved",
    asset: { ...ownerView(stored), ...(data ? { visibility: "private" } : {}) }
  });
}

export async function listKeepsakes(agent: AgentName, input: unknown) {
  const args = objectInput(input);
  const query = textField(args.query, "query", 120);
  const tag = args.tag === undefined ? "" : normalizeTag(args.tag);
  const shelf = args.shelf === undefined ? null : shelfFor(args.shelf);
  const limit = typeof args.limit === "number" && Number.isFinite(args.limit)
    ? Math.max(1, Math.min(15, Math.floor(args.limit)))
    : 10;
  const offset = typeof args.offset === "number" && Number.isSafeInteger(args.offset)
    ? Math.max(0, Math.min(1_000_000, args.offset))
    : 0;
  const collection = textField(args.collection, "collection", 80);
  if (args.scope !== undefined && args.scope !== "owned" && args.scope !== "shared") {
    throw new Error("Choose owned or shared keepsakes.");
  }
  const shared = args.scope === "shared";
  if (shared && collection) {
    throw new Error("Collections are visible to their owner.");
  }
  const db = getSupabaseAdmin();
  const { data, error } = await db.rpc("keepsake_search", {
    p_viewer: ownerFor(agent),
    p_shared: shared,
    p_include_archived: args.include_archived === true,
    p_query: query,
    p_tag: tag,
    p_shelf: shelf,
    p_collection: collection,
    p_offset: offset,
    p_limit: limit + 1
  });
  assertDatabase(error, "Could not read your keepsakes.");
  const rows = (data ?? []) as { asset: Asset; collections: string[] }[];
  return JSON.stringify({
    assets: rows.slice(0, limit).map(({ asset, collections }) => ({
      id: asset.id,
      owner_principal_id: asset.owner_principal_id,
      caption: asset.caption,
      description_excerpt: asset.description.slice(0, 280),
      memory_note_excerpt: asset.memory_note.slice(0, 280),
      source_title: asset.provenance.title,
      shelf: asset.shelf,
      tags: asset.tags,
      collections,
      status: asset.status,
      saved_at: asset.saved_at
    })),
    next_offset: rows.length > limit ? offset + limit : null
  });
}

export async function updateKeepsakeContext(agent: AgentName, input: unknown) {
  const args = objectInput(input);
  const owner = ownerFor(agent);
  const id = uuid(args.id, "id");
  const patch = {
    ...(args.caption === undefined ? {} : { caption: textField(args.caption, "caption", 240, true) }),
    ...(args.description === undefined ? {} : { description: textField(args.description, "description", 1600) }),
    ...(args.memory_note === undefined ? {} : { memory_note: textField(args.memory_note, "memory_note", 1600) }),
    ...(args.shelf === undefined ? {} : { shelf: shelfFor(args.shelf) }),
    ...(args.tags === undefined ? {} : { tags: tagsFor(args.tags) })
  };
  if (!Object.keys(patch).length) {
    throw new Error("Choose at least one field to update.");
  }
  const db = getSupabaseAdmin();
  const { data, error } = await db.from("keepsake_assets")
    .update(patch)
    .eq("id", id)
    .eq("owner_principal_id", owner)
    .in("status", ["active", "archived"])
    .select(ASSET_FIELDS)
    .maybeSingle();
  assertDatabase(error, "Could not update keepsake context.");
  if (!data) {
    throw new Error("No keepsake owned by this Agent was found.");
  }
  return JSON.stringify({ outcome: "updated", asset: ownerView(data as unknown as Asset) });
}

export async function setKeepsakeCollection(agent: AgentName, input: unknown) {
  const args = objectInput(input);
  const id = uuid(args.id, "id");
  const name = textField(args.collection, "collection", 80, true);
  if (args.action !== "add" && args.action !== "remove") {
    throw new Error("Choose add or remove.");
  }
  const { error } = await getSupabaseAdmin().rpc("keepsake_set_collection_membership", {
    p_owner: ownerFor(agent), p_asset_id: id, p_name: name, p_add: args.action === "add"
  });
  assertDatabase(error, "Could not update the collection for this owned keepsake.");
  return JSON.stringify({ id, collection: name, outcome: args.action === "add" ? "in_collection" : "outside_collection" });
}

export async function setKeepsakeShare(agent: AgentName, input: unknown) {
  const args = objectInput(input);
  const id = uuid(args.id, "id");
  const owner = ownerFor(agent);
  if ((args.recipient !== "soren" && args.recipient !== "varro") ||
      args.recipient === agent || (args.action !== "grant" && args.action !== "revoke")) {
    throw new Error("Choose another native Agent and grant or revoke view access.");
  }
  const recipient = ownerFor(args.recipient);
  const db = getSupabaseAdmin();
  await getOwnedAsset(db, owner, id);
  const now = new Date().toISOString();
  if (args.action === "grant") {
    const { error } = await db.from("keepsake_shares").upsert({
      asset_id: id, grantor_principal_id: owner, recipient_principal_id: recipient,
      permission: "view", granted_at: now, revoked_at: null
    }, { onConflict: "asset_id,recipient_principal_id" });
    assertDatabase(error, "Could not grant keepsake access.");
  } else {
    const { error } = await db.from("keepsake_shares").update({ revoked_at: now })
      .eq("asset_id", id).eq("grantor_principal_id", owner).eq("recipient_principal_id", recipient)
      .is("revoked_at", null);
    assertDatabase(error, "Could not revoke keepsake access.");
  }
  return JSON.stringify({ id, recipient, outcome: args.action === "grant" ? "view_granted" : "view_revoked" });
}

export async function viewKeepsake(agent: AgentName, input: unknown): Promise<ToolResultContentBlock[]> {
  const args = objectInput(input);
  const db = getSupabaseAdmin();
  const viewer = ownerFor(agent);
  const id = uuid(args.id, "id");
  const own = await findOwnedAsset(db, viewer, id);
  const asset = own ?? await findSharedAsset(db, viewer, id);
  if (!asset) {
    throw new Error("No accessible keepsake was found.");
  }
  const recipients = own ? await activeRecipients(db, own.id, viewer) : null;
  const bytes = await readPrivateFile(db, BUCKET, asset.storage_path);
  if (bytes.byteLength !== asset.size_bytes || sha256(bytes) !== asset.content_sha256) {
    throw new Error("The private file no longer matches its saved receipt.");
  }
  return previewKeepsakeMedia({ bytes, mime: asset.mime_type }, {
    asset: {
      ...ownerView(asset),
      visibility: recipients?.length || !own ? "shared" : "private",
      ...(recipients ? { view_recipients: recipients } : {})
    }
  }, args);
}

export async function setKeepsakeArchiveState(agent: AgentName, input: unknown) {
  const args = objectInput(input);
  if (args.action !== "archive" && args.action !== "restore") {
    throw new Error("Choose archive or restore.");
  }
  const id = uuid(args.id, "id");
  const owner = ownerFor(agent);
  const db = getSupabaseAdmin();
  const asset = await getOwnedAsset(db, owner, id);
  const archive = args.action === "archive";
  const status = archive ? "archived" : "active";
  if (asset.status === status) {
    return JSON.stringify({ outcome: "already_set", asset: ownerView(asset) });
  }
  const { data, error } = await db.from("keepsake_assets")
    .update({ status, archived_at: archive ? new Date().toISOString() : null })
    .eq("id", id)
    .eq("owner_principal_id", owner)
    .eq("status", asset.status)
    .select(ASSET_FIELDS)
    .maybeSingle();
  assertDatabase(error, "Could not update keepsake archive state.");
  const updated = data ? data as unknown as Asset : await getOwnedAsset(db, owner, id);
  if (updated.status !== status) {
    throw new Error("The archive state changed during this action. Check the asset and retry if needed.");
  }
  return JSON.stringify({
    outcome: data ? (archive ? "archived" : "restored") : "already_set",
    asset: ownerView(updated)
  });
}

async function findAssetBySource(db: Database, owner: string, sourceKey: string) {
  const { data, error } = await db.from("keepsake_assets")
    .select(ASSET_FIELDS)
    .eq("owner_principal_id", owner)
    .eq("source_key", sourceKey)
    .maybeSingle();
  assertDatabase(error, "Could not check the keepsake save.");
  return data as unknown as Asset | null;
}

async function findOwnedAsset(db: Database, owner: string, id: string) {
  const { data, error } = await db.from("keepsake_assets")
    .select(ASSET_FIELDS)
    .eq("owner_principal_id", owner)
    .eq("id", id)
    .in("status", ["active", "archived"])
    .maybeSingle();
  assertDatabase(error, "Could not read your keepsake.");
  return data as unknown as Asset | null;
}

async function getOwnedAsset(db: Database, owner: string, id: string) {
  const asset = await findOwnedAsset(db, owner, id);
  if (!asset) {
    throw new Error("No keepsake owned by this Agent was found.");
  }
  return asset;
}

async function findSharedAsset(db: Database, viewer: string, id: string) {
  const { data: share, error: shareError } = await db.from("keepsake_shares")
    .select("grantor_principal_id")
    .eq("asset_id", id)
    .eq("recipient_principal_id", viewer)
    .is("revoked_at", null)
    .maybeSingle();
  assertDatabase(shareError, "Could not check keepsake access.");
  if (!share) {
    return null;
  }
  const { data, error } = await db.from("keepsake_assets")
    .select(ASSET_FIELDS)
    .eq("owner_principal_id", share.grantor_principal_id)
    .eq("id", id)
    .eq("status", "active")
    .maybeSingle();
  assertDatabase(error, "Could not open the shared keepsake.");
  return data as unknown as Asset | null;
}

async function activeRecipients(db: Database, id: string, owner: string) {
  const { data, error } = await db.from("keepsake_shares")
    .select("recipient_principal_id")
    .eq("asset_id", id)
    .eq("grantor_principal_id", owner)
    .is("revoked_at", null);
  assertDatabase(error, "Could not check your keepsake shares.");
  return (data ?? []).map((share) => share.recipient_principal_id as string);
}

export async function deleteKeepsake(agent: AgentName, input: unknown) {
  const args = objectInput(input);
  const id = uuid(args.id, "id");
  if (uuid(args.confirm_id, "confirm_id") !== id) {
    throw new Error("Repeat the asset id to confirm permanent deletion.");
  }
  const owner = ownerFor(agent);
  const db = getSupabaseAdmin();
  let { data: row, error } = await db.from("keepsake_assets")
    .update({ status: "deleting", archived_at: null })
    .eq("id", id).eq("owner_principal_id", owner)
    .in("status", ["active", "archived"])
    .select("id, storage_path").maybeSingle();
  assertDatabase(error, "Could not reserve permanent deletion.");
  if (!row) {
    ({ data: row, error } = await db.from("keepsake_assets")
      .select("id, storage_path").eq("id", id).eq("owner_principal_id", owner)
      .eq("status", "deleting").maybeSingle());
    assertDatabase(error, "Could not check the deletion receipt.");
    if (!row) {
      return JSON.stringify({ id, outcome: "no_owned_asset_deleted" });
    }
  }
  const { error: storageError } = await db.storage.from(BUCKET).remove([row.storage_path]);
  assertDatabase(storageError, "Private file deletion did not finish. Retry the confirmed deletion.");
  const { error: deleteError } = await db.from("keepsake_assets").delete()
    .eq("id", id).eq("owner_principal_id", owner).eq("status", "deleting");
  assertDatabase(deleteError, "Private file was removed. Retry to finish deleting its library record.");
  return JSON.stringify({ id, outcome: "permanently_deleted" });
}

export async function shareKeepsakeInChat(agent: AgentName, input: unknown, context?: ToolExecutionContext) {
  const args = objectInput(input);
  const assetId = uuid(args.id, "id");
  const owner = ownerFor(agent);
  if (context?.source !== "chat_api" || context.conversationId !== `${agent}-main`) {
    throw new Error("Share a copy from your native Operator chat.");
  }
  const db = getSupabaseAdmin();
  const asset = await getOwnedAsset(db, owner, assetId);
  const title = args.title === undefined ? asset.caption : textField(args.title, "title", 240, true);
  const { error: reservationError } = await db.from("keepsake_chat_copies").upsert({
    asset_id: asset.id,
    conversation_id: context.conversationId,
    turn_id: context.turnId,
    agent,
    title,
    mime_type: asset.mime_type,
    size_bytes: asset.size_bytes,
    content_sha256: asset.content_sha256
  }, { onConflict: "turn_id,asset_id", ignoreDuplicates: true });
  assertDatabase(reservationError, "Could not reserve a chat copy.");

  const { data: copy, error } = await db.from("keepsake_chat_copies")
    .select("id, title, ready_at, content_sha256, mime_type")
    .eq("turn_id", context.turnId)
    .eq("asset_id", asset.id)
    .eq("agent", agent)
    .single();
  if (error || !copy) {
    throw new Error("Could not load the chat copy.");
  }
  if (!copy.ready_at) {
    const bytes = await readPrivateFile(db, BUCKET, asset.storage_path);
    if (sha256(bytes) !== copy.content_sha256) {
      throw new Error("The keepsake file no longer matches the copy receipt.");
    }
    await uploadVerifiedCopy(db, chatCopyPath(copy.id), bytes, copy.mime_type, copy.content_sha256);
    const { error: readyError } = await db.from("keepsake_chat_copies")
      .update({ ready_at: new Date().toISOString() })
      .eq("id", copy.id)
      .eq("agent", agent)
      .is("ready_at", null);
    assertDatabase(readyError, "Could not finish the chat copy.");
  }
  return JSON.stringify({ outcome: "copy_ready_for_chat_reply", title: copy.title });
}

export async function keepsakeCopiesForTurn(agent: AgentName, conversationId: string, turnId: string) {
  const { data, error } = await getSupabaseAdmin().from("keepsake_chat_copies")
    .select("id, title, size_bytes")
    .eq("agent", agent)
    .eq("conversation_id", conversationId)
    .eq("turn_id", turnId)
    .not("ready_at", "is", null)
    .order("created_at", { ascending: true });
  assertDatabase(error, "Could not attach the selected keepsake copy to this reply.");
  return (data ?? []) as KeepsakeChatCopy[];
}

export async function readPublishedKeepsakeCopy(id: string) {
  const db = getSupabaseAdmin();
  const { data: copy, error } = await db.from("keepsake_chat_copies")
    .select("id, turn_id, title, mime_type, content_sha256, conversation_id")
    .eq("id", uuid(id, "id"))
    .not("ready_at", "is", null)
    .maybeSingle();
  assertDatabase(error, "Could not load the shared chat copy.");
  if (!copy) {
    return null;
  }
  const { data: messages, error: messageError } = await db.from("conversation_messages")
    .select("content")
    .eq("conversation_id", copy.conversation_id)
    .eq("turn_id", copy.turn_id)
    .eq("role", "assistant")
    .eq("source", "chat_api");
  assertDatabase(messageError, "Could not verify the shared chat copy.");
  if (!(messages ?? []).some((message) =>
    keepsakeChatCopiesFromContent(message.content).some((posted) => posted.id === copy.id)
  )) {
    return null;
  }
  const bytes = await readPrivateFile(db, BUCKET, chatCopyPath(copy.id));
  if (sha256(bytes) !== copy.content_sha256) {
    throw new Error("The chat copy no longer matches its receipt.");
  }
  return { title: copy.title as string, mime: copy.mime_type as string, bytes };
}

function chatCopyPath(id: string) {
  return `chat-copies/${id}`;
}

async function uploadVerifiedCopy(db: Database, path: string, bytes: Buffer, mime: string, hash: string) {
  // A reserved row makes a partial copy recoverable. A duplicate object
  // must hold the same bytes before the reservation can be completed.
  const { error } = await db.storage.from(BUCKET).upload(path, bytes, { contentType: mime, upsert: false });
  if (error) {
    let stored: Buffer;
    try {
      stored = await readPrivateFile(db, BUCKET, path);
    } catch {
      throw new Error("Could not copy the file into private Storage. Retry the action.");
    }
    if (sha256(stored) !== hash) {
      throw new Error("The pending private copy failed its checksum verification.");
    }
  }
}

async function readPrivateFile(db: Database, bucket: string, path: string, maxBytes = MAX_KEEPSAKE_BYTES) {
  const { data, error } = await db.storage.from(bucket)
    .download(path, {}, { signal: AbortSignal.timeout(15_000) })
    .asStream();
  if (error || !data) {
    throw new Error("Could not read the authorized file from Storage.");
  }

  const chunks: Uint8Array[] = [];
  const reader = data.getReader();
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error(privateFileSizeLimit(maxBytes));
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (!size) {
    throw new Error("The storage object is empty.");
  }
  return Buffer.concat(chunks, size);
}

function privateFileSizeLimit(maxBytes: number) {
  if (maxBytes === MAX_LRC_BYTES) return "Timed lyrics can be at most 64 KiB.";
  return maxBytes === MAX_TIMED_MEDIA_BYTES
    ? "Audio and video source files can be at most 10 MiB."
    : "Keepsake files can be at most 4 MiB.";
}

function ownerView({ storage_path: _path, source_key: _sourceKey, ...asset }: Asset) {
  return asset;
}

function ownerFor(agent: AgentName) {
  if (agent !== "soren" && agent !== "varro") {
    throw new Error("Keepsakes are available to native runtime Agents.");
  }
  return `agent:${agent}`;
}

function sha256(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

function objectInput(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Keepsake tools require an object input.");
  }
  return input as Record<string, unknown>;
}

function uuid(value: unknown, field: string) {
  if (typeof value !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)) {
    throw new Error(`${field} must be a valid UUID.`);
  }
  return value.toLowerCase();
}

function sourceText(value: unknown, max: number) {
  return typeof value === "string" ? Array.from(value).slice(0, max).join("") : null;
}

function textField(value: unknown, field: string, max: number, required = false) {
  if (value === undefined && !required) {
    return "";
  }
  if (typeof value !== "string") {
    throw new Error(`${field} must be text.`);
  }
  const text = value.trim();
  if ((required && !text) || text.length > max || text.includes("\u0000")) {
    throw new Error(`${field} must be ${required ? "1 to" : "at most"} ${max} characters with no null bytes.`);
  }
  return text;
}

function tagsFor(value: unknown) {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > 12) {
    throw new Error("Provide at most 12 tags.");
  }
  return [...new Set(value.map(normalizeTag))];
}

function normalizeTag(value: unknown) {
  const tag = textField(value, "tag", 48, true).toLowerCase();
  if (/[\u0000-\u001f]/u.test(tag)) {
    throw new Error("Each keepsake tag must fit on one line.");
  }
  return tag;
}

function shelfFor(value: unknown) {
  if (value !== "near_term" && value !== "keepsakes") {
    throw new Error("Choose the near_term or keepsakes shelf.");
  }
  return value;
}

function assertDatabase(error: unknown, message: string) {
  if (error) {
    // Provider error details can contain the very private metadata being saved.
    throw new Error(message);
  }
}
