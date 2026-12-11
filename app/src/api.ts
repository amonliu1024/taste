import type { AssetRecord, FormRecord, ItemRecord, TrashRecord, WebsiteResult } from "./types";

function clearMediaCache(): void {
  try {
    navigator.serviceWorker?.controller?.postMessage({ type: "CLEAR_MEDIA_CACHE" });
  } catch { /* ignore */ }
  try {
    if ("caches" in window) void caches.delete("taste-media-v1");
  } catch { /* ignore */ }
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const isFormData = typeof FormData !== "undefined" && options.body instanceof FormData;
  const response = await fetch(import.meta.env.BASE_URL + path.slice(1), {
    ...options,
    headers: options.body && !isFormData
      ? { "content-type": "application/json", ...(options.headers ?? {}) }
      : options.headers,
  });
  if (response.status === 401) clearMediaCache();
  const value = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(value.error ?? "请求失败。 ");
  return value;
}

async function sha256File(file: File): Promise<string | null> {
  if (!globalThis.crypto?.subtle) return null;
  try {
    const buffer = await file.arrayBuffer();
    const digest = await globalThis.crypto.subtle.digest("SHA-256", buffer);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  }
}

export const api = {
  async items(query = ""): Promise<ItemRecord[]> {
    return (await request<{ items: ItemRecord[] }>(`/api/items?q=${encodeURIComponent(query)}`)).items;
  },
  async forms(): Promise<FormRecord[]> {
    return (await request<{ forms: FormRecord[] }>("/api/forms")).forms;
  },
  async item(id: string): Promise<ItemRecord> {
    return (await request<{ item: ItemRecord }>(`/api/items/${id}`)).item;
  },
  async createItem(title: string, note: string, tags: string[]): Promise<ItemRecord> {
    return (await request<{ item: ItemRecord }>("/api/items", { method: "POST", body: JSON.stringify({ title, note, tags }) })).item;
  },
  addLink(url: string, title: string, note: string, tags: string[]): Promise<WebsiteResult> {
    return request("/api/links", { method: "POST", body: JSON.stringify({ url, title, note, tags }) });
  },
  recaptureLink(id: string): Promise<WebsiteResult> {
    return request(`/api/items/${id}/recapture`, { method: "POST", body: "{}" });
  },
  async updateItem(id: string, patch: { title?: string; note?: string; tags?: string[]; url?: string }): Promise<ItemRecord> {
    return (await request<{ item: ItemRecord }>(`/api/items/${id}`, { method: "PATCH", body: JSON.stringify(patch) })).item;
  },
  async frontItem(id: string): Promise<ItemRecord[]> {
    return (await request<{ items: ItemRecord[] }>(`/api/items/${id}/front`, { method: "POST", body: "{}" })).items;
  },
  async moveItemBefore(id: string, beforeItemId: string): Promise<ItemRecord[]> {
    return (await request<{ items: ItemRecord[] }>(`/api/items/${id}/before/${beforeItemId}`, { method: "POST", body: "{}" })).items;
  },
  async reorderItems(itemIds: string[]): Promise<ItemRecord[]> {
    return (await request<{ items: ItemRecord[] }>("/api/items/reorder", { method: "POST", body: JSON.stringify({ itemIds }) })).items;
  },
  updateItemKeepalive(id: string, patch: { title: string; note: string; tags: string[] }): void {
    void fetch(`${import.meta.env.BASE_URL}api/items/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
      keepalive: true,
    });
  },
  async upload(files: File[], title: string, note: string, tags: string[], itemId?: string): Promise<ItemRecord> {
    // 浏览器支持 Web Crypto 时先算哈希预检去重，重复文件 0 字节秒拒。
    const hashes = await Promise.all(files.map((file) => sha256File(file)));
    if (hashes.every((hash): hash is string => Boolean(hash))) {
      const seen = new Set<string>();
      for (let index = 0; index < hashes.length; index += 1) {
        if (seen.has(hashes[index])) throw new Error(`本次导入包含重复文件：${files[index].name}`);
        seen.add(hashes[index]);
      }
      const { duplicates } = await request<{ duplicates: Array<{ sha256: string; assetId: string }> }>("/api/assets/check-hashes", {
        method: "POST",
        body: JSON.stringify({ hashes }),
      });
      if (duplicates.length > 0) {
        const hit = duplicates[0];
        const matchedIndex = hashes.indexOf(hit.sha256);
        const name = matchedIndex >= 0 ? files[matchedIndex].name : hit.sha256;
        throw new Error(`重复文件已存在：${name}（文件 ${hit.assetId}）`);
      }
    }

    const form = new FormData();
    if (title) form.append("title", title);
    if (note) form.append("note", note);
    if (itemId) form.append("itemId", itemId);
    if (tags.length > 0) form.append("tags", JSON.stringify(tags));
    for (const file of files) {
      form.append("files", file, file.name);
    }
    return (await request<{ item: ItemRecord }>("/api/import/uploads", {
      method: "POST",
      body: form,
    })).item;
  },
  async layout(assetId: string, layout: { x: number; y: number; width: number; height: number }): Promise<AssetRecord> {
    return (await request<{ asset: AssetRecord }>(`/api/assets/${assetId}`, { method: "PATCH", body: JSON.stringify(layout) })).asset;
  },
  exportUrl(assetIds: string[]): string {
    return `${import.meta.env.BASE_URL}api/export?ids=${assetIds.map(encodeURIComponent).join(",")}`;
  },
  async moveAsset(assetId: string, targetItemId: string | null): Promise<AssetRecord> {
    return (await request<{ asset: AssetRecord }>(`/api/assets/${assetId}`, { method: "PATCH", body: JSON.stringify({ targetItemId }) })).asset;
  },
  async trashAsset(assetId: string): Promise<AssetRecord> {
    return (await request<{ asset: AssetRecord }>(`/api/assets/${assetId}/trash`, { method: "POST", body: "{}" })).asset;
  },
  async restoreAsset(assetId: string): Promise<AssetRecord> {
    return (await request<{ asset: AssetRecord }>(`/api/assets/${assetId}/restore`, { method: "POST", body: "{}" })).asset;
  },
  async trashItem(itemId: string): Promise<ItemRecord> {
    return (await request<{ item: ItemRecord }>(`/api/items/${itemId}/trash`, { method: "POST", body: "{}" })).item;
  },
  async restoreItem(itemId: string): Promise<ItemRecord> {
    return (await request<{ item: ItemRecord }>(`/api/items/${itemId}/restore`, { method: "POST", body: "{}" })).item;
  },
  async staged(): Promise<AssetRecord[]> {
    return (await request<{ assets: AssetRecord[] }>("/api/staged")).assets;
  },
  async createFromStaged(assetIds: string[], title = ""): Promise<ItemRecord> {
    return (await request<{ item: ItemRecord }>("/api/staged/items", { method: "POST", body: JSON.stringify({ assetIds, title }) })).item;
  },
  async trash(): Promise<TrashRecord> {
    return request<TrashRecord>("/api/trash");
  },
  async emptyTrash(): Promise<{ deletedItems: number; deletedAssets: number }> {
    return request("/api/trash/empty", { method: "POST", body: JSON.stringify({ confirm: "DELETE" }) });
  },
};
