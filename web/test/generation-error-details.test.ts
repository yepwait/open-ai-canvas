import { describe, expect, test } from "bun:test";
import { CONTENT_MODERATION_MESSAGE, generationErrorMessage, generationFailureMetadata } from "../src/lib/generation-error";
import { STORAGE_LIMIT_REASONS } from "../src/lib/workspace-storage";
import { ResourceUploadError } from "../src/services/api/resources";

describe("参考素材上传错误", () => {
    test("取消优先于超时，上传超时和模型超时独立", () => {
        const canceled = new DOMException("timeout", "AbortError");
        for (const code of ["ECONNABORTED", "ETIMEDOUT"]) {
            expect(generationErrorMessage(new ResourceUploadError("upload", { permanent: false, code, cause: canceled }))).toBe("已取消");
            const cause = new Error("transport", { cause: { code } });
            expect(generationErrorMessage(new ResourceUploadError("upload", { permanent: false, cause }))).toContain("请压缩图片体积");
        }
        expect(generationErrorMessage({ reason: "storage_upload_timeout" })).toContain("参考素材上传超时");
        expect(generationErrorMessage({ reason: "timeout" })).toContain("模型服务响应超时");
    });

    test("配额和容量保留上传限制详情", () => {
        for (const reason of ["quota_exceeded", "storage_capacity_exceeded"]) {
            const message = "每个账号 UTC 自然日上传总量必须小于 1GB";
            expect(generationErrorMessage(new ResourceUploadError(message, { reason, permanent: true, status: 403 }))).toBe(message);
        }
        expect(generationErrorMessage({ reason: "quota_exceeded" })).toContain("积分");
    });

    test.each([
        [409, "resource_upload_in_progress", "正在上传"],
        [413, "invalid_argument", "文件过大"],
        [429, "rate_limited", "上传过于频繁"],
        [400, "storage_configuration_error", "对象存储配置"],
        [503, "storage_temporarily_unavailable", "暂不可用"],
        [500, "storage_upload_failed", "参考素材上传失败"],
    ])("上传状态 %i / %s", (status, reason, hint) => {
        const error = new ResourceUploadError("参考图片上传失败", { status, reason, permanent: false });
        expect(generationErrorMessage(error)).toContain(hint);
    });

    test("仅已知配置错误提示检查存储", () => {
        expect(generationErrorMessage("参考图片上传失败：NoSuchBucket")).toContain("对象存储配置");
        expect(generationErrorMessage("参考图片上传失败：Network Error")).not.toContain("对象存储配置");
        expect(generationErrorMessage(new ResourceUploadError("MaxBytesError", { permanent: true }))).toContain("压缩");
    });
});

test("Agent history quota explains recovery without offering file storage", () => {
    const reason = "agent_history_capacity_exceeded";
    expect(generationErrorMessage({ reason })).toContain("管理员");
    expect(generationErrorMessage({ reason })).not.toMatch(/充值|购买|素材/);
    expect(STORAGE_LIMIT_REASONS.has(reason)).toBe(false);
    expect(STORAGE_LIMIT_REASONS.has("storage_capacity_exceeded")).toBe(true);
});

describe("safe upstream error details", () => {
    const detail = "非常抱歉，生成的图片可能违反了关于裸露、色情或情色内容的防护限制。请重试或修改提示语。";
    test("drops upstream detail from the card", () => {
        const message = `模型服务拒绝了请求，请检查模型和参数；上游：${detail}`;
        expect(generationErrorMessage(new Error(message))).toBe("模型服务拒绝了请求，请检查模型和参数");
    });
    test("does not replace a safe upstream message with a generic HTTP hint", () => {
        const message = `模型服务暂时不可用（HTTP 500）；上游：${detail}`;
        expect(generationErrorMessage(message)).toBe("模型服务暂时不可用，请稍后再试。");
        expect(generationErrorMessage("模型服务暂时不可用（HTTP 500）")).toBe("模型服务暂时不可用，请稍后再试。");
    });
    test("keeps details when moderation metadata is stored", () => {
        const message = `内容审核未通过；上游：${detail}`;
        const metadata = generationFailureMetadata(message, "test prompt");
        expect(metadata.errorDetails).toBe(CONTENT_MODERATION_MESSAGE);
        expect(metadata.generationErrorCode).toBe("sensitive_words_detected");
    });
    test("gives actionable hints for known upstream failures", () => {
        expect(generationErrorMessage(`模型服务暂时不可用（HTTP 503）；上游：model_not_found request id abc`)).toContain("更换模型");
        expect(generationErrorMessage(`模型服务拒绝请求；上游：image file too large 25MB`)).toContain("压缩图片");
    });
    test("upstream marker does not bypass URL hiding", () => {
        expect(generationErrorMessage("模型服务请求失败；上游：https://private.test")).toBe("模型服务请求失败");
    });
});
