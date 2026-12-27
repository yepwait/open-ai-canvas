import { afterEach, expect, spyOn, test } from "bun:test";
import type { InternalAxiosRequestConfig } from "axios";
import localforage from "localforage";
import { getActiveUserScope, setActiveUserScope } from "@/lib/user-scope";
import { apiClient } from "@/services/api/request";
import { prepareBackendGenerationTask } from "@/services/api/generation-task";
import { uploadImageSingleflight } from "@/services/image-upload-singleflight";
import * as imageStorage from "@/services/image-storage";
import { getCachedResourceBlob } from "@/services/resource-blob-cache";
import { createModelChannel, defaultConfig, encodeChannelModel } from "@/stores/use-config-store";

const adapter = apiClient.defaults.adapter;
const scope = getActiveUserScope();
const channel = createModelChannel({ id: "test", interfaceType: "openai-image", models: ["sample"] });
const config = { ...defaultConfig, channels: [channel], model: encodeChannelModel(channel.id, "sample") };
const image = (value: string) => new Blob([value], { type: "image/png" });

afterEach(() => {
    apiClient.defaults.adapter = adapter;
    setActiveUserScope(scope);
});

function success(config: InternalAxiosRequestConfig, id: string) {
    return { status: 200, statusText: "OK", headers: {}, config, data: { code: 0, data: { resource: { id, mimeType: "image/png" } } } };
}

function holdUploads() {
    const requests: InternalAxiosRequestConfig[] = [];
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    apiClient.defaults.adapter = async (config) => {
        requests.push(config);
        ready.resolve();
        await release.promise;
        return success(config, "shared");
    };
    return { requests, ready: ready.promise, release: release.resolve };
}

test("同内容并发共享，进度只发给活跃等待者，成功复用本地键并预热 Blob", async () => {
    setActiveUserScope("first");
    const held = holdUploads();
    const controller = new AbortController();
    const progress: number[] = [];
    const first = uploadImageSingleflight(image("same"), { idempotencyKey: "image:first", signal: controller.signal }, () => progress.push(1));
    await held.ready;
    const second = uploadImageSingleflight(image("same"), { idempotencyKey: "image:second" }, () => progress.push(2));
    await Bun.sleep(10);
    const request = held.requests[0];
    expect(request.headers.get("X-Idempotency-Key")).toBe("image:first");
    const update = () => request.onUploadProgress?.({ loaded: 1, total: 4, bytes: 1, lengthComputable: true });
    update();
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(request.signal?.aborted).toBe(false);
    update();
    held.release();
    expect((await second).id).toBe("shared");
    expect(progress).toEqual([1, 2, 2]);
    expect(await (await getCachedResourceBlob("resource:shared"))?.text()).toBe("same");
    await uploadImageSingleflight(image("same"), { idempotencyKey: "image:second" });
    expect(held.requests).toHaveLength(1);
    await uploadImageSingleflight(image("changed"), { idempotencyKey: "image:second" });
    expect(held.requests).toHaveLength(2);
    setActiveUserScope("other");
    await uploadImageSingleflight(image("changed"), { idempotencyKey: "image:second" });
    expect(held.requests).toHaveLength(3);
});

test("全部取消后可立即重传，旧请求结束不干扰新请求", async () => {
    const held = holdUploads();
    const controllers = [new AbortController(), new AbortController()];
    const upload = (signal?: AbortSignal) => uploadImageSingleflight(image("cancel"), { signal, idempotencyKey: "image:cancel" });
    const pending = Promise.allSettled(controllers.map((controller) => upload(controller.signal)));
    await held.ready;
    await Bun.sleep(10);
    controllers.forEach((controller) => controller.abort());
    expect((await pending).every((result) => result.status === "rejected" && result.reason.name === "AbortError")).toBe(true);
    expect(held.requests[0].signal?.aborted).toBe(true);
    const next = holdUploads();
    const retry = upload();
    await next.ready;
    held.release();
    await Bun.sleep(5);
    const joined = upload();
    await Bun.sleep(10);
    next.release();
    await Promise.all([retry, joined]);
    expect(next.requests).toHaveLength(1);
});

test("直接上传和生成前补传共享请求，无本地键使用内容指纹", async () => {
    const held = holdUploads();
    const task = prepareBackendGenerationTask({
        mode: "image",
        config,
        prompt: "test",
        referenceImages: [{ id: "ref", name: "ref.png", type: "image/png", dataUrl: "data:image/png;base64,c2hhcmVk" }],
    });
    await held.ready;
    const direct = imageStorage.uploadImage(image("shared"), undefined, { width: 1, height: 1 });
    await Bun.sleep(10);
    held.release();
    expect((await task).input).toMatchObject({ referenceImages: [{ storageKey: "resource:shared" }] });
    expect((await direct).storageKey).toBe("resource:shared");
    expect(held.requests).toHaveLength(1);
    expect(held.requests[0].headers.get("X-Idempotency-Key")).toMatch(/^[a-f0-9]{64}$/);
});

test("补传沿用本地键，保留失败链和调用方取消语义", async () => {
    const storageKey = "image:local-key";
    const read = spyOn(imageStorage, "getImageBlob").mockResolvedValue(image("local"));
    const prepare = (signal?: AbortSignal) =>
        prepareBackendGenerationTask({
            mode: "image",
            config,
            signal,
            prompt: "test",
            referenceImages: [{ id: "local", name: "test.png", type: "image/png", dataUrl: "", storageKey }],
        });
    try {
        apiClient.defaults.adapter = async (request) => {
            expect(request.headers.get("X-Idempotency-Key")).toBe(storageKey);
            return { ...success(request, "unused"), data: { code: 40301, reason: "quota_exceeded", msg: "上传配额不足" } };
        };
        await expect(prepare()).rejects.toMatchObject({ status: 200, code: 40301, reason: "quota_exceeded", cause: { name: "ResourceUploadError", cause: { name: "ApiError" } } });
        const held = holdUploads();
        const controller = new AbortController();
        const pending = prepare(controller.signal);
        await held.ready;
        controller.abort();
        await expect(pending).rejects.toMatchObject({ name: "AbortError" });
        expect(held.requests[0].signal?.aborted).toBe(true);
        held.release();
    } finally {
        read.mockRestore();
    }
});

test("计算摘要时取消立即返回且不上传", async () => {
    const held = holdUploads();
    const pending = image("hashing");
    const digest = Promise.withResolvers<ArrayBuffer>();
    pending.arrayBuffer = () => digest.promise;
    const controller = new AbortController();
    const upload = uploadImageSingleflight(pending, { signal: controller.signal });
    controller.abort();
    await expect(upload).rejects.toMatchObject({ name: "AbortError" });
    digest.resolve(new ArrayBuffer(0));
    expect(held.requests).toHaveLength(0);
});

test("失败后清理，摘要读取失败时独立上传", async () => {
    const keys: unknown[] = [];
    apiClient.defaults.adapter = async (config) => {
        keys.push(config.headers.get("X-Idempotency-Key"));
        if (keys.length === 1) throw new Error("offline");
        return success(config, "retry");
    };
    const upload = () => uploadImageSingleflight(image("retry"), { idempotencyKey: "image:retry" });
    await expect(upload()).rejects.toThrow("offline");
    expect((await upload()).id).toBe("retry");
    const unreadable = image("unreadable");
    unreadable.arrayBuffer = async () => {
        throw new Error("unsupported");
    };
    await Promise.all([uploadImageSingleflight(unreadable), uploadImageSingleflight(unreadable)]);
    expect(keys).toEqual(["image:retry", "image:retry", undefined, undefined]);
});

test("超过 50 MiB 不整块读取，独立发起分片上传", async () => {
    const blob = image("chunk");
    Object.defineProperty(blob, "size", { value: 51 * 1024 * 1024 });
    const read = spyOn(blob, "arrayBuffer");
    let sessions = 0;
    apiClient.defaults.adapter = async (request) => {
        if (request.url?.endsWith("/uploads")) {
            sessions++;
            return { ...success(request, "unused"), data: { code: 0, data: { uploadId: String(sessions), chunkCount: 1, chunkSize: blob.size } } };
        }
        return success(request, "chunked");
    };
    await Promise.all([uploadImageSingleflight(blob), uploadImageSingleflight(blob)]);
    expect(read).not.toHaveBeenCalled();
    expect(sessions).toBe(2);
});

test("可重试错误暂存原件并返回幂等键，永久错误和取消不写入", async () => {
    const stored = new Map<string, Blob>();
    const create = spyOn(localforage, "createInstance").mockReturnValue({
        setItem: async (key: string, blob: Blob) => stored.set(key, blob),
    } as unknown as LocalForage);
    const modulePath = "../src/services/image-storage.ts?upload-fallback";
    const storage: typeof imageStorage = await import(modulePath).finally(() => create.mockRestore());
    let idempotencyKey: unknown;
    let reason = "resource_upload_in_progress";
    apiClient.defaults.adapter = async (request) => {
        idempotencyKey = request.headers.get("X-Idempotency-Key");
        return { ...success(request, "unused"), status: 409, data: { code: 409, reason, msg: "pending" } };
    };
    const original = image("fallback");
    const size = { width: 1, height: 1 };
    const result = await storage.uploadImage(original, undefined, size);
    expect(result).toMatchObject({ storageKey: idempotencyKey, pendingRemoteUpload: true, remoteUploadError: "pending" });
    expect(stored.get(result.storageKey)).toBe(original);
    URL.revokeObjectURL(result.url);
    reason = "conflict";
    await expect(storage.uploadImage(original, undefined, size)).rejects.toMatchObject({ permanent: true });
    await expect(storage.uploadImage(original, undefined, size, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
    expect(stored.size).toBe(1);
});
