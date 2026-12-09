import { describe, expect, it } from "vitest";
import { applyMuteDeltasToMuteListDraft, buildUpdatedMuteListDraft } from "../src/utils/auth";
import {
  createReportDraft,
  MAX_REPORT_DETAILS_LENGTH,
  REPORT_EVENT_KIND,
  REPORT_REASONS,
} from "../src/utils/reporting";
import { CompactSocialGraph } from "../src/worker/compactGraph";

const PK_A = "a".repeat(64);
const PK_B = "b".repeat(64);
const PK_C = "c".repeat(64);
const EV_ID = "d".repeat(64);

describe("createReportDraft", () => {
  it("builds NIP-56 kind 1984 drafts for each report reason with lowercase hex tags", () => {
    const target = { id: EV_ID.toUpperCase(), pubkey: PK_B.toUpperCase() };
    for (const reason of REPORT_REASONS) {
      const draft = createReportDraft(target, reason.value, "  Extra details  ", 1_700_000_000);
      expect(draft).toEqual({
        kind: REPORT_EVENT_KIND,
        created_at: 1_700_000_000,
        content: "Extra details",
        tags: [
          ["e", EV_ID, reason.value],
          ["p", PK_B],
        ],
      });
    }
  });

  it("rejects malformed ids, unknown reasons, and overly long details", () => {
    expect(() => createReportDraft({ id: "bad", pubkey: PK_B }, "spam")).toThrow("Invalid post");
    expect(() => createReportDraft({ id: EV_ID, pubkey: "bad" }, "spam")).toThrow("Invalid post");
    expect(() =>
      createReportDraft({ id: EV_ID, pubkey: PK_B }, "bogus" as never)
    ).toThrow("Choose a reason");
    expect(() =>
      createReportDraft({ id: EV_ID, pubkey: PK_B }, "spam", "x".repeat(MAX_REPORT_DETAILS_LENGTH + 1))
    ).toThrow("2,000");
  });
});

describe("mute list draft & compact graph mute lookups", () => {
  it("preserves non-p tags, private encrypted content, and monotonic created_at", () => {
    const base = {
      created_at: 2_000,
      content: "nip44-encrypted-private-mutes",
      tags: [
        ["t", "spam"],
        ["p", PK_A],
        ["word", "giveaway"],
      ],
    };

    const muted = buildUpdatedMuteListDraft(base, PK_B, true, 1_500);
    expect(muted.kind).toBe(10000);
    expect(muted.created_at).toBe(2_001);
    expect(muted.content).toBe("nip44-encrypted-private-mutes");
    expect(muted.tags).toEqual([
      ["t", "spam"],
      ["p", PK_A],
      ["word", "giveaway"],
      ["p", PK_B],
    ]);

    const unmuted = applyMuteDeltasToMuteListDraft(
      muted,
      [
        [PK_A, false],
        [PK_C, true],
      ],
      2_500
    );
    expect(unmuted.kind).toBe(10000);
    expect(unmuted.created_at).toBe(2_500);
    expect(unmuted.content).toBe("nip44-encrypted-private-mutes");
    expect(unmuted.tags).toEqual([
      ["t", "spam"],
      ["word", "giveaway"],
      ["p", PK_B],
      ["p", PK_C],
    ]);
  });

  it("exposes muted pubkeys from CompactSocialGraph", () => {
    const g = CompactSocialGraph.empty(PK_A);
    g.applyEvent({
      kind: 10000,
      pubkey: PK_A,
      created_at: 100,
      tags: [
        ["p", PK_B],
        ["p", PK_C],
      ],
    });
    expect(new Set(g.getMutedPubKeys(PK_A))).toEqual(new Set([PK_B, PK_C]));

    g.applyEvent({
      kind: 10000,
      pubkey: PK_A,
      created_at: 101,
      tags: [["p", PK_C]],
    });
    expect(g.getMutedPubKeys(PK_A)).toEqual([PK_C]);
  });
});
