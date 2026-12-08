import { describe, expect, it } from "vitest";
import { createHashtreeProfileSearch, parseBlossomServers } from "../src/utils/profileSearch";

describe("profileSearch helpers", () => {
  it("parses custom Blossom server lists and infers read/write roles", () => {
    expect(parseBlossomServers(null)).toEqual([
      { url: "https://upload.iris.to", read: false, write: true },
      { url: "https://cdn.iris.to", read: true, write: false },
    ]);
    expect(parseBlossomServers("https://cdn.example.com, https://upload.example.com")).toEqual([
      { url: "https://cdn.example.com", read: true, write: false },
      { url: "https://upload.example.com", read: false, write: true },
    ]);
  });

  it("returns null for missing or invalid nhash index refs", () => {
    expect(createHashtreeProfileSearch(null)).toBeNull();
    expect(createHashtreeProfileSearch("not-an-nhash")).toBeNull();
    expect(createHashtreeProfileSearch("nhash1invalid")).toBeNull();
  });
});
