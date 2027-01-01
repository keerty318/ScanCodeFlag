import type { FileStore, StoredObjectMetadata } from "@/domain/data/file-store";

/** In-memory FileStore for tests. */
export class MemoryFileStore implements FileStore {
  objects = new Map<string, { bytes: Uint8Array; contentType: string | null }>();
  deleted: string[] = [];
  put(path: string, text: string, contentType: string | null) {
    this.objects.set(path, { bytes: new TextEncoder().encode(text), contentType });
  }
  text(path: string): string | null {
    const o = this.objects.get(path);
    return o ? new TextDecoder().decode(o.bytes) : null;
  }
  async getMetadata(path: string): Promise<StoredObjectMetadata | null> {
    const o = this.objects.get(path);
    return o ? { size: o.bytes.length, contentType: o.contentType } : null;
  }
  async download(path: string) {
    const o = this.objects.get(path);
    if (!o) throw new Error(`No object at ${path}`);
    return o.bytes;
  }
  async upload(path: string, data: Uint8Array, contentType: string) {
    this.objects.set(path, { bytes: data, contentType });
  }
  async delete(path: string) {
    this.deleted.push(path);
    this.objects.delete(path);
  }
}
