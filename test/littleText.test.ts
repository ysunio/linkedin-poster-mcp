import { describe, expect, it } from "vitest";
import { escapeLittleText, extractHashtags, toCommentary } from "../src/littleText.js";

describe("escapeLittleText", () => {
  it("escapes every reserved character", () => {
    expect(escapeLittleText("\\|{}@[]()<>#*_~")).toBe("\\\\\\|\\{\\}\\@\\[\\]\\(\\)\\<\\>\\#\\*\\_\\~");
  });
  it("leaves normal text, emoji and newlines untouched", () => {
    const s = "Hello, world! 🚀\nLine 2: 50% off — \"quoted\" & 'single'.";
    expect(escapeLittleText(s)).toBe(s);
  });
  it("escapes parentheses that would otherwise truncate a post", () => {
    expect(escapeLittleText("Results (Q3) are in")).toBe("Results \\(Q3\\) are in");
  });
});

describe("toCommentary", () => {
  it("turns hashtags into LinkedIn hashtag templates", () => {
    expect(toCommentary("Shipping #MCP today #AI_agents!")).toBe("Shipping {hashtag|\\#|MCP} today {hashtag|\\#|AI\\_agents}!");
  });
  it("handles hashtags at start, after newline and unicode", () => {
    expect(toCommentary("#hello\n#café")).toBe("{hashtag|\\#|hello}\n{hashtag|\\#|café}");
  });
  it("does not treat numbers, URL fragments or C# as hashtags", () => {
    expect(toCommentary("Issue #123")).toBe("Issue \\#123");
    expect(toCommentary("see https://x.com/a#section")).toBe("see https://x.com/a\\#section");
    expect(toCommentary("I like C#")).toBe("I like C\\#");
  });
  it("escapes everything when hashtags are disabled", () => {
    expect(toCommentary("#tag (x)", { hashtags: false })).toBe("\\#tag \\(x\\)");
  });
  it("escapes @mentions-like text so it is published verbatim", () => {
    expect(toCommentary("email me @ work")).toBe("email me \\@ work");
  });
});

it("extractHashtags", () => {
  expect(extractHashtags("a #one b #two_2 c #3 d")).toEqual(["one", "two_2"]);
});
