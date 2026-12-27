import { loadRasterImage } from "@/lib/image-raster";

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_EDGE = 2048;
const MAX_PIXELS = 64 * 1024 * 1024;
const libraryOriginals = new WeakSet<Blob>();

export async function uploadLibraryOriginals(files: FileList, upload: (files: FileList) => Promise<string[]>) {
    const originals = Array.from(files);
    originals.forEach((file) => libraryOriginals.add(file));
    try {
        return await upload(files);
    } finally {
        originals.forEach((file) => libraryOriginals.delete(file));
    }
}

function checkCancelled(signal?: AbortSignal) {
    if (signal?.aborted) throw new DOMException("参考图处理已取消", "AbortError");
}

async function skipAnimation(blob: Blob, signal?: AbortSignal) {
    const header = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    const signature = String.fromCharCode(...header);
    if (signature.startsWith("GIF8")) return true;
    if (signature.slice(4, 8) === "ftyp") {
        const boxSize = new DataView(header.buffer).getUint32(0);
        if (boxSize < 16 || boxSize > Math.min(blob.size, 4096)) return true;
        if (signature.endsWith("avis")) return true;
        const compatibleBrands = new Uint8Array(await blob.slice(16, boxSize).arrayBuffer());
        for (let offset = 0; offset + 4 <= compatibleBrands.length; offset += 4) {
            if (String.fromCharCode(...compatibleBrands.subarray(offset, offset + 4)) === "avis") return true;
        }
        return false;
    }
    const png = signature.startsWith("\x89PNG\r\n\x1a\n");
    const webp = signature.startsWith("RIFF") && signature.endsWith("WEBP");
    if (!png && !webp) return false;
    let offset = png ? 8 : 12;
    for (let count = 0; offset + 8 <= blob.size && count < 256; count++) {
        checkCancelled(signal);
        const chunk = new DataView(await blob.slice(offset, offset + 8).arrayBuffer());
        const name = String.fromCharCode(...new Uint8Array(chunk.buffer, png ? 4 : 0, 4));
        const size = chunk.getUint32(png ? 0 : 4, webp);
        if (png && name === "IDAT") return false;
        if (name === "acTL" || name === "ANIM" || name === "ANMF") return true;
        offset += size + (png ? 12 : 8 + (size % 2));
    }
    return png || offset !== blob.size;
}

function hasTransparency(context: CanvasRenderingContext2D, image: HTMLImageElement) {
    const { width, height } = context.canvas;
    for (let top = 0; top < image.naturalHeight; top += height) {
        for (let left = 0; left < image.naturalWidth; left += width) {
            const columns = Math.min(width, image.naturalWidth - left);
            const rows = Math.min(height, image.naturalHeight - top);
            context.clearRect(0, 0, width, height);
            context.drawImage(image, left, top, columns, rows, 0, 0, columns, rows);
            const pixels = context.getImageData(0, 0, columns, rows).data;
            for (let index = 3; index < pixels.length; index += 4) {
                if (pixels[index] < 255) return true;
            }
        }
    }
    return false;
}

function encode(canvas: HTMLCanvasElement, mime: string, signal?: AbortSignal) {
    let deadline: ReturnType<typeof setTimeout>;
    let cancel: () => void;
    return new Promise<Blob | null>((resolve, reject) => {
        cancel = () => reject(new DOMException("图片编码中止", "AbortError"));
        deadline = setTimeout(() => reject(new Error("图片编码超时")), 15000);
        signal?.addEventListener("abort", cancel, { once: true });
        canvas.toBlob(resolve, mime, 0.88);
    }).finally(() => {
        clearTimeout(deadline);
        signal?.removeEventListener("abort", cancel);
    });
}

export async function compressReferenceImage(blob: Blob, signal?: AbortSignal): Promise<Blob> {
    checkCancelled(signal);
    if (libraryOriginals.has(blob) || !/^image\/(png|jpeg|webp|bmp|avif)$/i.test(blob.type) || typeof document === "undefined") return blob;
    let url: string | undefined;
    try {
        const animated = await skipAnimation(blob, signal);
        checkCancelled(signal);
        if (animated) return blob;
        url = URL.createObjectURL(blob);
        const image = await loadRasterImage(url, signal);
        checkCancelled(signal);
        const { naturalWidth: width, naturalHeight: height } = image;
        const edge = Math.max(width, height);
        if (width * height > MAX_PIXELS || (blob.size <= MAX_BYTES && edge <= MAX_EDGE)) return blob;
        const scale = Math.min(1, MAX_EDGE / edge);
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(width * scale);
        canvas.height = Math.round(height * scale);
        if (!canvas.width || !canvas.height) return blob;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (!context) return blob;
        const transparent = hasTransparency(context, image);
        context.clearRect(0, 0, canvas.width, canvas.height);
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        for (const mime of ["image/webp", transparent ? "image/png" : "image/jpeg"]) {
            const output = await encode(canvas, mime, signal);
            checkCancelled(signal);
            if (output?.type === mime) return output.size > 0 && output.size < blob.size ? output : blob;
        }
        return blob;
    } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        checkCancelled(signal);
        return blob;
    } finally {
        if (url) URL.revokeObjectURL(url);
    }
}
