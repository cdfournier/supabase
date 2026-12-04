import { NextResponse } from "next/server";
import { readPublishedKeepsakeCopy } from "@/lib/tools/keepsakes";

const PRIVATE_HEADERS = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

export async function GET(_request: Request, context: { params: Promise<{ copyId: string }> }) {
  const { copyId } = await context.params;
  try {
    const copy = await readPublishedKeepsakeCopy(copyId);
    if (!copy) {
      return NextResponse.json({ error: "Chat attachment not found." }, { status: 404, headers: PRIVATE_HEADERS });
    }
    const extensions: Record<string, string> = {
      "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
      "application/pdf": "pdf",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
      "text/markdown": "md", "text/plain": "txt", "text/csv": "csv", "application/json": "json"
    };
    const extension = extensions[copy.mime] ?? "bin";
    const filename = encodeURIComponent(`${copy.title}.${extension}`).replace(/[!'()*]/g, (character) =>
      "%" + character.charCodeAt(0).toString(16).toUpperCase()
    );
    return new NextResponse(new Uint8Array(copy.bytes), { headers: {
      ...PRIVATE_HEADERS,
      "Content-Type": copy.mime,
      "Content-Disposition": `attachment; filename*=UTF-8''${filename}`
    } });
  } catch {
    return NextResponse.json({ error: "Chat attachment unavailable." }, { status: 404, headers: PRIVATE_HEADERS });
  }
}
