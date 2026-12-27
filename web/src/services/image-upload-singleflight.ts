import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { resourceStorageKey, uploadResourceFile, type RemoteResource, type ResourceUploadMeta } from "@/services/api/resources";
import { primeResourceBlobCache } from "@/services/resource-blob-cache";

const MAX_DIGEST_BYTES = 50 * 1024 * 1024;
const MAX_RESOLVED_KEYS = 256;
type Waiter = { onProgress?: (uploaded: number, total: number) => void; storageKey?: string };
type Flight = {
    promise: Promise<RemoteResource>;
    controller: AbortController;
    waiters: Set<Waiter>;
    digest?: string;
};
const flights = new Map<string, Flight>();
const resolved = new Map<string, { digest: string; resourceKey: string; resource: RemoteResource }>();

async function fingerprint(blob: Blob) {
    if (blob.size > MAX_DIGEST_BYTES) return;
    try {
        const subtle = globalThis.crypto?.subtle;
        if (!subtle) return;
        const hash = await subtle.digest("SHA-256", await blob.arrayBuffer());
        return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    } catch {
        return undefined;
    }
}

function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal, onCancel?: () => void) {
    if (!signal) return promise;
    return new Promise<T>((resolve, reject) => {
        const cancel = () => {
            reject(new DOMException("图片上传已取消", "AbortError"));
            onCancel?.();
        };
        signal.addEventListener("abort", cancel, { once: true });
        if (signal.aborted) cancel();
        promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
    });
}

function waitForUpload(entry: Flight, waiter: Waiter, signal?: AbortSignal) {
    entry.waiters.add(waiter);
    return waitWithSignal(entry.promise, signal, () => {
        entry.waiters.delete(waiter);
        if (!entry.waiters.size) entry.controller.abort();
    });
}

export async function uploadImageSingleflight(blob: Blob, meta: Omit<ResourceUploadMeta, "expectedUserId"> = {}, onProgress?: Waiter["onProgress"]) {
    const session = captureUserSession();
    const { signal } = meta;
    if (signal?.aborted) throw new DOMException("图片上传已取消", "AbortError");
    const digest = await waitWithSignal(fingerprint(blob), signal);
    assertCurrentUserSession(session);
    if (signal?.aborted) throw new DOMException("图片上传已取消", "AbortError");
    const prefix = `${session.version}:${session.scope}:image:`;
    const localKey = meta.idempotencyKey?.trim();
    const storageKey = localKey ? prefix + localKey : undefined;
    const cached = storageKey && resolved.get(storageKey);
    if (cached && cached.digest === digest) {
        return cached.resource;
    }
    const key = digest && prefix + digest;
    const waiter = { storageKey, onProgress };
    const pending = key && flights.get(key);
    if (pending && !pending.controller.signal.aborted) return waitForUpload(pending, waiter, signal);

    const controller = new AbortController();
    const waiters = new Set<Waiter>();
    const options = { ...meta, expectedUserId: session.scope, idempotencyKey: localKey || digest, signal: controller.signal };
    const promise = uploadResourceFile(blob, "image", options, (loaded, total) => {
        for (const active of waiters) active.onProgress?.(loaded, total);
    })
        .then((resource) => {
            assertCurrentUserSession(session);
            if (controller.signal.aborted) throw new DOMException("图片上传已取消", "AbortError");
            const resourceKey = resourceStorageKey(resource.id);
            void primeResourceBlobCache(resourceKey, blob).catch((error) => console.warn("图片缓存预热失败", error));
            for (const active of waiters) {
                if (!active.storageKey || !entry.digest) continue;
                resolved.set(active.storageKey, { digest: entry.digest, resourceKey, resource });
                if (resolved.size > MAX_RESOLVED_KEYS) resolved.delete(resolved.keys().next().value!);
            }
            return resource;
        })
        .finally(() => {
            waiters.clear();
            if (key && flights.get(key) === entry) flights.delete(key);
        });
    const entry: Flight = { promise, controller, waiters, digest };
    if (key) flights.set(key, entry);
    return waitForUpload(entry, waiter, signal);
}
