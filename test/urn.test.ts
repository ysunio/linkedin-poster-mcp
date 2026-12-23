import { describe, expect, it } from "vitest";
import { InvalidTargetError, normalizeCommentUrn, parseCommentUrn, postUrl, resolveTarget, rootPostOfComment } from "../src/urn.js";

describe("resolveTarget", () => {
  it.each([
    ["urn:li:activity:7123456789012345678", "urn:li:activity:7123456789012345678"],
    ["urn:li:share:7123456789012345678", "urn:li:share:7123456789012345678"],
    ["urn:li:ugcPost:7123456789012345678", "urn:li:ugcPost:7123456789012345678"],
    ["urn%3Ali%3Aactivity%3A7123456789012345678", "urn:li:activity:7123456789012345678"],
    ["7123456789012345678", "urn:li:activity:7123456789012345678"],
    ["  urn:li:activity:7123456789012345678  ", "urn:li:activity:7123456789012345678"],
    ["https://www.linkedin.com/feed/update/urn:li:activity:7123456789012345678/", "urn:li:activity:7123456789012345678"],
    ["https://www.linkedin.com/feed/update/urn%3Ali%3Ashare%3A7123456789012345678", "urn:li:share:7123456789012345678"],
    ["https://www.linkedin.com/feed/update/urn:li:ugcPost:7123456789012345678?utm_source=share", "urn:li:ugcPost:7123456789012345678"],
    ["https://linkedin.com/embed/feed/update/urn:li:share:7123456789012345678", "urn:li:share:7123456789012345678"],
    [
      "https://www.linkedin.com/posts/jane-doe-1a2b3c_ai-agents-mcp-activity-7123456789012345678-AbCd?utm_source=share&utm_medium=member_desktop",
      "urn:li:activity:7123456789012345678",
    ],
    ["https://www.linkedin.com/posts/acme_launch-ugcPost-7123456789012345678-x_Yz", "urn:li:ugcPost:7123456789012345678"],
    ["www.linkedin.com/posts/jane_slug-activity-7123456789012345678-AbCd/", "urn:li:activity:7123456789012345678"],
    ["https://in.linkedin.com/posts/jane_slug-activity-7123456789012345678-AbCd", "urn:li:activity:7123456789012345678"],
  ])("%s → %s", (input, expected) => {
    expect(resolveTarget(input).postUrn).toBe(expected);
  });

  it("extracts commentUrn and replyUrn from comment permalinks (short form)", () => {
    const url =
      "https://www.linkedin.com/feed/update/urn:li:activity:7100000000000000001?commentUrn=urn%3Ali%3Acomment%3A%28activity%3A7100000000000000001%2C7100000000000000002%29&replyUrn=urn%3Ali%3Acomment%3A%28activity%3A7100000000000000001%2C7100000000000000003%29";
    expect(resolveTarget(url)).toEqual({
      postUrn: "urn:li:activity:7100000000000000001",
      commentUrn: "urn:li:comment:(urn:li:activity:7100000000000000001,7100000000000000002)",
      replyUrn: "urn:li:comment:(urn:li:activity:7100000000000000001,7100000000000000003)",
    });
  });

  it("accepts a raw comment URN and derives the post", () => {
    expect(resolveTarget("urn:li:comment:(activity:7100000000000000001,7100000000000000002)")).toEqual({
      postUrn: "urn:li:activity:7100000000000000001",
      commentUrn: "urn:li:comment:(urn:li:activity:7100000000000000001,7100000000000000002)",
    });
  });

  it.each([
    "",
    "   ",
    "hello world",
    "https://example.com/posts/x-activity-7123456789012345678-a",
    "https://www.linkedin.com/in/someone/",
    "https://lnkd.in/abcd",
    "urn:li:person:abc",
  ])("rejects %j", (input) => {
    expect(() => resolveTarget(input)).toThrow(InvalidTargetError);
  });
});

describe("comment URNs", () => {
  it("normalizes short and nested forms", () => {
    expect(normalizeCommentUrn("urn:li:comment:(ugcPost:1234567890,55)")).toBe("urn:li:comment:(urn:li:ugcPost:1234567890,55)");
    expect(normalizeCommentUrn("urn:li:comment:(comment:(activity:1234567890,55),66)")).toBe(
      "urn:li:comment:(urn:li:comment:(urn:li:activity:1234567890,55),66)",
    );
    expect(normalizeCommentUrn("urn:li:comment:(urn:li:activity:1234567890,55)")).toBe("urn:li:comment:(urn:li:activity:1234567890,55)");
  });

  it("parses into parent + id", () => {
    expect(parseCommentUrn("urn:li:comment:(urn:li:share:1234567890,987)")).toEqual({
      parentUrn: "urn:li:share:1234567890",
      commentId: "987",
      urn: "urn:li:comment:(urn:li:share:1234567890,987)",
    });
    const nested = parseCommentUrn("urn:li:comment:(urn:li:comment:(urn:li:activity:1234567890,55),66)");
    expect(nested.parentUrn).toBe("urn:li:comment:(urn:li:activity:1234567890,55)");
    expect(nested.commentId).toBe("66");
    expect(rootPostOfComment(nested.urn)).toBe("urn:li:activity:1234567890");
  });

  it("rejects malformed comment URNs", () => {
    expect(() => parseCommentUrn("urn:li:comment:(urn:li:activity:1234567890)")).toThrow();
    expect(() => parseCommentUrn("urn:li:comment:(urn:li:activity:1234567890,abc)")).toThrow();
    expect(() => parseCommentUrn("urn:li:comment:(urn:li:person:x,1)")).toThrow();
  });
});

it("postUrl builds a feed URL", () => {
  expect(postUrl("urn:li:share:1")).toBe("https://www.linkedin.com/feed/update/urn:li:share:1/");
});
