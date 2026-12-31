import { describe, it, expect } from "vitest";
import { isPhoneOrTablet } from "./device-class";

describe("isPhoneOrTablet", () => {
  it("tells phones and tablets from computers", () => {
    const is = (userAgent: string, maxTouchPoints = 0) => isPhoneOrTablet({ userAgent, maxTouchPoints });
    expect(is("Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15", 5)).toBe(true);
    expect(is("Mozilla/5.0 (Linux; Android 16; Pixel 9) Chrome/140 Mobile", 5)).toBe(true);
    expect(is("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 5)).toBe(true);
    expect(is("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 0)).toBe(false);
    expect(is("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140", 10)).toBe(false);
  });
});
