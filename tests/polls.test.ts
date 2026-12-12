import { describe, expect, it } from "vitest";
import type { NostrEvent } from "nostr-pubsub";
import {
  buildPollEventDraft,
  parsePollEvent,
  POLL_KIND,
  POLL_RESPONSE_KIND,
} from "@iris/nostr-content/polls";
import { tallySocialGraphPollResponses } from "../src/utils/pollResponses";
import { createReportDraft, REPORT_EVENT_KIND } from "../src/utils/reporting";
import {
  buildIrisEventUrl,
  classifyEventCategory,
  extractEventPreview,
  P2P_ALLOWED_KINDS,
  SOCIAL_LIVE_KINDS,
} from "../src/utils/liveActivityStream";
import { getLongformMetadata, PROFILE_INTERACTION_KINDS } from "../src/utils/noteParser";

const VIEWER = "1".repeat(64);
const FOLLOWED = "2".repeat(64);
const OVERMUTED = "3".repeat(64);
const OUTSIDER = "4".repeat(64);
const POLL_ID = "a".repeat(64);

function makeVote(idChar: string, pubkey: string, optionId: string): NostrEvent {
  return {
    id: idChar.repeat(64),
    pubkey,
    created_at: 1_700_000_200,
    kind: POLL_RESPONSE_KIND,
    content: "",
    tags: [
      ["e", POLL_ID],
      ["response", optionId],
    ],
    sig: "f".repeat(128),
  };
}

describe("iris-graph NIP-88 polls and shared iris-kit helpers", () => {
  it("counts only votes accepted by the social graph / non-overmuted filter plus the viewer", async () => {
    const draft = buildPollEventDraft({
      question: "Best graph layout?",
      options: [
        { id: "barnes", label: "Barnes-Hut" },
        { id: "pm", label: "Particle-Mesh" },
      ],
      endsAt: 1_700_010_000,
      createdAt: 1_700_000_000,
    });
    const poll = parsePollEvent({ ...draft, id: POLL_ID, pubkey: FOLLOWED });
    expect(poll).not.toBeNull();

    const allowedInGraph = new Set([FOLLOWED]);
    const tally = await tallySocialGraphPollResponses(
      poll!,
      [
        makeVote("1", VIEWER, "pm"),
        makeVote("2", FOLLOWED, "pm"),
        makeVote("3", OVERMUTED, "barnes"),
        makeVote("4", OUTSIDER, "barnes"),
      ],
      VIEWER,
      async (pubKeys) => new Set(pubKeys.filter((pk) => allowedInGraph.has(pk))),
      1_700_005_000
    );

    expect(tally.totalVoters).toBe(2);
    expect(tally.filteredOutCount).toBe(2);
    expect(tally.viewerOptionIds).toEqual(["pm"]);
    expect(tally.options.find((o) => o.id === "pm")?.count).toBe(2);
    expect(tally.options.find((o) => o.id === "barnes")?.count).toBe(0);
  });

  it("re-exports NIP-56 report and NIP-23 longform helpers from iris-kit and includes kind 1068 in interactions", () => {
    expect(PROFILE_INTERACTION_KINDS).toContain(POLL_KIND);
    const report = createReportDraft({ id: POLL_ID, pubkey: FOLLOWED }, "spam", "bot", 1_700_000_000);
    expect(report.kind).toBe(REPORT_EVENT_KIND);
    expect(
      getLongformMetadata({
        kind: 30023,
        tags: [
          ["title", "Graph Notes"],
          ["image", "javascript:alert(1)"],
        ],
      })
    ).toEqual({
      title: "Graph Notes",
      summary: null,
      image: null,
    });
  });

  it("includes kind 1068 polls and kind 1018 votes in live whisper stream previews and links", () => {
    expect(SOCIAL_LIVE_KINDS).toContain(POLL_KIND);
    expect(SOCIAL_LIVE_KINDS).toContain(POLL_RESPONSE_KIND);
    expect(P2P_ALLOWED_KINDS).toContain(POLL_KIND);
    expect(P2P_ALLOWED_KINDS).toContain(POLL_RESPONSE_KIND);
    expect(classifyEventCategory(POLL_KIND)).toBe("note");
    expect(classifyEventCategory(POLL_RESPONSE_KIND)).toBe("reaction");
    expect(extractEventPreview({ kind: POLL_KIND, content: "Best Nostr client?", tags: [] })).toEqual({
      kind: POLL_KIND,
      icon: "poll",
      text: "Best Nostr client?",
    });
    expect(
      extractEventPreview({ kind: POLL_RESPONSE_KIND, content: "", tags: [["e", POLL_ID], ["response", "a"]] })
    ).toEqual({
      kind: POLL_RESPONSE_KIND,
      icon: "poll",
      text: "voted in a poll",
    });
    const pollUrl = buildIrisEventUrl({ id: POLL_ID, kind: POLL_KIND, pubkey: FOLLOWED, tags: [] });
    const voteUrl = buildIrisEventUrl({
      id: "b".repeat(64),
      kind: POLL_RESPONSE_KIND,
      pubkey: VIEWER,
      tags: [["e", POLL_ID], ["response", "a"]],
    });
    expect(pollUrl).toBeDefined();
    expect(voteUrl).toBe(pollUrl);
  });
});
