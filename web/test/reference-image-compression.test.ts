import { afterEach, expect, test } from "bun:test";
import { compressReferenceImage, uploadLibraryOriginals } from "@/lib/reference-image-compression";
import { apiClient } from "@/services/api/request";
import { uploadImage, uploadReferenceImage } from "@/services/image-storage";

const browser = { document: globalThis.document, Image: globalThis.Image };
const adapter = apiClient.defaults.adapter;
const file = (size = 100, type = "image/jpeg") => new File([new Uint8Array(size)], "input", { type });

afterEach(() => {
    apiClient.defaults.adapter = adapter;
    Object.assign(globalThis, browser);
});

function raster(width = 4096, height = 2048, alpha = 255) {
    const formats: string[] = [];
    const state = { decodes: 0, webp: true, fail: false, outputSize: 5, alpha, formats };
    const canvas = {
        width: 0,
        height: 0,
        getContext() {
            return {
                canvas,
                clearRect() {},
                drawImage() {},
                getImageData() {
                    if (state.fail) throw new Error("canvas unavailable");
                    return { data: [0, 0, 0, state.alpha] };
                },
            };
        },
        toBlob(callback: (blob: Blob) => void, type: string) {
            formats.push(type);
            callback(file(state.outputSize, type === "image/webp" && !state.webp ? "image/png" : type));
        },
    };
    class Picture {
        naturalWidth = width;
        naturalHeight = height;
        onload?: () => void;
        set src(url: string) {
            if (!url) return;
            if (state.formats.length) {
                this.naturalWidth = canvas.width;
                this.naturalHeight = canvas.height;
            }
            state.decodes++;
            queueMicrotask(() => this.onload?.());
        }
    }
    Object.assign(globalThis, { Image: Picture, document: { createElement: () => canvas } });
    return { state, canvas };
}

test("阈值严格大于 2 MiB 或 2048px，等比缩小且不放大", async () => {
    const exact = file(2 * 1024 * 1024);
    const small = raster(2048, 1024);
    expect(await compressReferenceImage(exact)).toBe(exact);
    expect(small.state.formats).toEqual([]);
    const large = raster(1024, 512);
    expect((await compressReferenceImage(file(exact.size + 1))).type).toBe("image/webp");
    expect(large.canvas).toMatchObject({ width: 1024, height: 512 });
    const portrait = raster(1500, 3000);
    expect((await compressReferenceImage(file())).size).toBe(5);
    expect(portrait.canvas).toMatchObject({ width: 1024, height: 2048 });
});

test("动画、矢量与素材库原件跳过解码", async () => {
    const { state } = raster();
    const png = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), new Uint8Array(4), "acTL", new Uint8Array(64)], { type: "image/png" });
    const animatedWebp = (chunk: string) => new Blob(["RIFF", new Uint8Array(4), "WEBPVP8X", new Uint8Array(4), chunk, new Uint8Array(64)], { type: "image/webp" });
    const animatedAvif = new Blob([new Uint8Array([0, 0, 0, 20]), "ftypavif", new Uint8Array(4), "avis"], { type: "image/avif" });
    for (const input of [file(100, "image/gif"), file(100, "image/svg+xml"), png, animatedWebp("ANIM"), animatedWebp("ANMF"), animatedAvif]) {
        expect(await compressReferenceImage(input)).toBe(input);
    }
    const original = file();
    await uploadLibraryOriginals([original] as unknown as FileList, async (files) => {
        expect(await compressReferenceImage(files[0])).toBe(original);
        return [];
    });
    expect(state.decodes).toBe(0);
    expect(await compressReferenceImage(original)).not.toBe(original);
});

test("只有参考图入口上传缩放后的尺寸和 MIME，普通上传使用原件", async () => {
    const uploads: unknown[] = [];
    apiClient.defaults.adapter = async (config) => {
        const form = config.data as FormData;
        const blob = form.get("file") as File;
        uploads.push([form.get("width"), form.get("height"), blob.type, blob.size]);
        return { config, status: 200, statusText: "OK", headers: {}, data: { code: 0, data: { resource: { id: "uploaded" } } } };
    };
    raster();
    const original = file();
    await uploadImage(original);
    await uploadReferenceImage(original);
    expect(uploads).toEqual([
        ["4096", "2048", "image/jpeg", 100],
        ["2048", "1024", "image/webp", 5],
    ]);
});

test("WebP MIME 不匹配时透明像素用 PNG，不透明用 JPEG", async () => {
    for (const alpha of [0, 254, 255]) {
        const { state } = raster(3000, 1000, alpha);
        state.webp = false;
        const expected = alpha === 255 ? "image/jpeg" : "image/png";
        expect((await compressReferenceImage(file())).type).toBe(expected);
        expect(state.formats).toEqual(["image/webp", expected]);
    }
});

test("解码和画布失败、尺寸无效、超出像素上限或无压缩收益均返回原件", async () => {
    const original = file();
    for (const [width, height] of [
        [0, 50],
        [10000, 10000],
        [1, 10000],
    ]) {
        const { state } = raster(width, height);
        expect(await compressReferenceImage(original)).toBe(original);
        expect(state.formats).toEqual([]);
    }
    const { state } = raster();
    for (const size of [0, 100, 101]) {
        state.outputSize = size;
        expect(await compressReferenceImage(original)).toBe(original);
    }
    state.fail = true;
    expect(await compressReferenceImage(original)).toBe(original);
});

test("主动取消始终抛 AbortError", async () => {
    raster();
    const controller = new AbortController();
    const pending = compressReferenceImage(file(), controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await expect(compressReferenceImage(file(), controller.signal)).rejects.toMatchObject({ name: "AbortError" });
});

test("编码中取消保留 AbortError 和中止原因", async () => {
    const { canvas } = raster();
    const controller = new AbortController();
    canvas.toBlob = () => controller.abort();
    await expect(compressReferenceImage(file(), controller.signal)).rejects.toMatchObject({ name: "AbortError", message: "图片编码中止" });
});
