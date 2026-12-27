import { describe, expect, it } from "vitest";
import { ensureZvecRuntime, formatZvecPlatformSupport, getZvecPlatformSupport, isZvecPlatformSupported, zvecPlatformUnsupportedMessage } from "../src/core/zvec.js";

describe("zvec platform support", () => {
  it("reuses the initialized binding and still guards the cached path", () => {
    const binding = ensureZvecRuntime();
    expect(binding.ZVecOpen).toBeTypeOf("function");
    expect(ensureZvecRuntime()).toBe(binding);
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      expect(() => ensureZvecRuntime()).toThrow(zvecPlatformUnsupportedMessage());
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("recognizes supported targets", () => {
    const support = getZvecPlatformSupport("darwin", "arm64");

    expect(support.supported).toBe(true);
    expect(support.current).toBe("darwin/arm64");
    expect(support.supportedTargets).toEqual(["darwin/arm64", "linux/arm64"]);
    expect(isZvecPlatformSupported("linux", "arm64")).toBe(true);
  });

  it("formats unsupported targets with the supported matrix", () => {
    expect(isZvecPlatformSupported("linux", "x64")).toBe(false);
    expect(isZvecPlatformSupported("win32", "x64")).toBe(false);
    expect(formatZvecPlatformSupport("win32", "x64")).toBe(
      "win32/x64 unsupported (supported: darwin/arm64, linux/arm64)",
    );
    expect(zvecPlatformUnsupportedMessage("win32", "x64")).toBe(
      "현재 플랫폼에서는 zvec를 지원하지 않습니다: win32/x64 unsupported (supported: darwin/arm64, linux/arm64)",
    );
  });
});
