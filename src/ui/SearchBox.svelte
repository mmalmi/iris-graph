<script lang="ts">
  import * as nip19 from "nostr-tools/nip19";
  import Avatar from "./Avatar.svelte";
  import Badge from "./Badge.svelte";
  import UserName from "./UserName.svelte";
  import { clearHoveredGraphUser, setHoveredGraphUser } from "../utils/hoverHighlight";
  import { normalizeTopicTag, openTopicView } from "../utils/topicFocus";
  import { graphClient } from "../worker/graphClient";
  import type { SearchHit } from "../worker/protocol";

  const NOSTR_REGEX = /(?:nostr:)?((?:npub|nprofile)1[a-z0-9]{58,300})/i;
  const HEX_REGEX = /^[0-9a-f]{64}$/i;
  const MAX_RESULTS = 10;

  function decodePubKeyInput(raw: string): string | null {
    const trimmed = raw.trim();
    if (HEX_REGEX.test(trimmed)) return trimmed.toLowerCase();
    const match = trimmed.match(NOSTR_REGEX);
    if (!match) return null;
    try {
      const decoded = nip19.decode(match[1].toLowerCase());
      if (decoded.type === "npub") return decoded.data;
      if (decoded.type === "nprofile") return decoded.data.pubkey;
    } catch {
      return null;
    }
    return null;
  }

  interface Props {
    onSelect?: (pubKey: string) => void;
    profileCount: number;
    graphVersion?: number;
    menuOpen?: boolean;
    onToggleMenu?: () => void;
  }

  let {
    onSelect = undefined,
    profileCount,
    graphVersion = 0,
    menuOpen = false,
    onToggleMenu = undefined,
  }: Props = $props();

  let searchResults = $state<SearchHit[]>([]);
  let activeResult = $state(0);
  let value = $state("");
  let containerEl = $state<HTMLDivElement | null>(null);
  let latestQuery = "";

  const hasProfiles = $derived(profileCount > 0);
  const hashtagQuery = $derived.by(() => {
    const v = value.trim();
    if (!v.startsWith("#")) return "";
    return normalizeTopicTag(v);
  });
  const totalDropdownItems = $derived((hashtagQuery ? 1 : 0) + searchResults.length);

  $effect(() => {
    void hasProfiles;
    const v = value.trim();
    latestQuery = v;
    if (!v) {
      searchResults = [];
      return;
    }

    const directPubKey = decodePubKeyInput(v);
    if (directPubKey) {
      value = "";
      searchResults = [];
      onSelect?.(directPubKey);
      return;
    }

    if (v.startsWith("#")) {
      activeResult = 0;
      searchResults = [];
      return;
    }

    const timer = setTimeout(async () => {
      try {
        const hits = await graphClient.search(v, MAX_RESULTS);
        if (latestQuery !== v) return;
        activeResult = 0;
        searchResults = hits;
      } catch (err) {
        console.warn("Profile search failed:", err);
      }
    }, 25);

    return () => clearTimeout(timer);
  });

  $effect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (containerEl && !containerEl.contains(e.target as Node)) {
        searchResults = [];
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  });

  function handleSelectTopic(tag: string) {
    if (!tag) return;
    openTopicView(tag);
    value = "";
    searchResults = [];
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      if (value || searchResults.length) {
        value = "";
        searchResults = [];
      }
      return;
    }
    if (totalDropdownItems === 0) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      activeResult = (activeResult + 1) % totalDropdownItems;
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      activeResult = (activeResult - 1 + totalDropdownItems) % totalDropdownItems;
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (hashtagQuery && activeResult === 0) {
        handleSelectTopic(hashtagQuery);
        return;
      }
      const profileIdx = hashtagQuery ? activeResult - 1 : activeResult;
      const item = searchResults[profileIdx] ?? searchResults[0];
      if (item) {
        handleSelect(item.pubKey);
      } else if (hashtagQuery) {
        handleSelectTopic(hashtagQuery);
      }
    }
  }

  function handleSelect(pubKey: string) {
    clearHoveredGraphUser(pubKey);
    onSelect?.(pubKey);
    value = "";
    searchResults = [];
  }
</script>

<div bind:this={containerEl} class="relative w-full pointer-events-auto select-none">
  <div
    class="flex items-center gap-1.5 h-10 md:h-11 rounded-full border glass-control px-1.5 focus-within:border-violet-400/70 transition-colors"
  >
    {#if onToggleMenu}
      <button
        type="button"
        data-testid="topbar-menu-btn"
        onclick={onToggleMenu}
        class={`inline-flex items-center justify-center w-8 h-8 md:w-9 md:h-9 rounded-full shrink-0 transition-colors cursor-pointer ${
          menuOpen
            ? "bg-violet-500/30 text-violet-100"
            : "text-slate-300 hover:bg-slate-700/60 hover:text-white"
        }`}
        aria-label={menuOpen ? "Close menu" : "Open menu"}
        title={menuOpen ? "Close menu" : "Menu"}
      >
        {#if menuOpen}
          <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
            <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
          </svg>
        {:else}
          <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
            <path
              fill-rule="evenodd"
              d="M2 4.75A.75.75 0 012.75 4h14.5a.75.75 0 010 1.5H2.75A.75.75 0 012 4.75zm0 5A.75.75 0 012.75 9h14.5a.75.75 0 010 1.5H2.75A.75.75 0 012 9.75zm0 5a.75.75 0 01.75-.75h14.5a.75.75 0 010 1.5H2.75a.75.75 0 01-.75-.75z"
              clip-rule="evenodd"
            />
          </svg>
        {/if}
      </button>
    {/if}

    <input
      type="text"
      class="flex-1 min-w-0 bg-transparent text-sm text-slate-100 placeholder:text-slate-400 focus:outline-none pl-1.5 pr-1"
      placeholder={profileCount > 0
        ? `Search ${profileCount >= 1000 ? `${Math.round(profileCount / 1000)}k` : profileCount} profiles or user ID…`
        : "Search Nostr or paste user ID…"}
      title="Search profiles, #hashtags, or user ID"
      bind:value
      onkeydown={handleKeyDown}
    />

    {#if value}
      <button
        type="button"
        onclick={() => {
          value = "";
          searchResults = [];
        }}
        class="inline-flex items-center justify-center w-7 h-7 mr-0.5 rounded-full text-slate-400 hover:text-white hover:bg-slate-800/90 transition-colors cursor-pointer shrink-0"
        aria-label="Clear search"
      >
        <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
          <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
        </svg>
      </button>
    {:else}
      <span class="inline-flex items-center justify-center w-7 h-7 mr-0.5 text-slate-400 shrink-0 pointer-events-none">
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          class="text-slate-400/80 shrink-0"
          aria-hidden="true"
        >
          <circle cx="11" cy="11" r="8" />
          <path d="m21 21-4.3-4.3" />
        </svg>
      </span>
    {/if}
  </div>

  {#if totalDropdownItems > 0}
    <ul
      class="absolute left-0 right-0 top-full mt-2 rounded-2xl border glass-popover z-50 p-1.5 max-h-[min(60dvh,420px)] overflow-y-auto flex flex-col gap-0.5"
    >
      {#if hashtagQuery}
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
        <li
          data-testid="search-topic-option"
          class={`cursor-pointer rounded-xl transition-colors ${
            activeResult === 0 ? "bg-slate-800/95" : "hover:bg-slate-800/65"
          }`}
          onclick={() => handleSelectTopic(hashtagQuery)}
        >
          <div class="flex items-center justify-between gap-3 py-2 px-2.5">
            <div class="flex items-center gap-2.5 min-w-0">
              <span
                class="inline-flex items-center justify-center w-[34px] h-[34px] rounded-full bg-amber-400/15 border border-amber-300/35 text-amber-300 shrink-0"
              >
                <svg viewBox="0 0 20 20" fill="currentColor" class="w-4 h-4" aria-hidden="true">
                  <path
                    d="M10.868 2.884c-.321-.772-1.415-.772-1.736 0l-1.83 4.401-4.753.381c-.833.067-1.171 1.107-.536 1.651l3.62 3.102-1.106 4.637c-.194.813.691 1.456 1.405 1.02L10 15.591l4.069 2.485c.713.436 1.598-.207 1.404-1.02l-1.106-4.637 3.62-3.102c.635-.544.297-1.584-.536-1.65l-4.752-.382-1.831-4.401z"
                  />
                </svg>
              </span>
              <div class="min-w-0">
                <div class="text-sm font-medium text-amber-200 truncate">#{hashtagQuery}</div>
                <div class="text-[11px] text-slate-400 truncate">Highlight authors in graph</div>
              </div>
            </div>
            <span class="text-[11px] font-medium text-amber-300/80 shrink-0">Topic</span>
          </div>
        </li>
      {/if}
      {#each searchResults as result, index (result.pubKey)}
        {@const rowIndex = hashtagQuery ? index + 1 : index}
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
        <li
          class={`cursor-pointer rounded-xl transition-colors ${
            rowIndex === activeResult ? "bg-slate-800/95" : "hover:bg-slate-800/65"
          }`}
          onmouseenter={() => {
            setHoveredGraphUser(result.pubKey);
            graphClient.prefetchProfileCard(result.pubKey);
          }}
          onpointerdown={() => graphClient.prefetchProfileCard(result.pubKey)}
          onmouseleave={() => clearHoveredGraphUser(result.pubKey)}
          onclick={() => handleSelect(result.pubKey)}
        >
          <div class="flex flex-row items-center justify-between gap-3 py-2 px-2.5">
            <div class="flex items-center gap-2.5 min-w-0">
              <Avatar
                width={34}
                showBadge={false}
                pubKey={result.pubKey}
                name={result.name}
                nip05={result.nip05}
                picture={result.picture}
              />
              <div class="min-w-0">
                <div class="flex items-center gap-1.5">
                  <UserName
                    pubKey={result.pubKey}
                    name={result.name}
                    nip05={result.nip05}
                    className="truncate text-sm"
                    highlightQuery={value}
                  />
                  <Badge
                    distance={result.distance}
                    followedByFriendsCount={result.followedByFriendsCount}
                  />
                </div>
              </div>
            </div>
            <div class="text-right text-[11px] text-slate-400 shrink-0">
              {#if result.followedByFriendsCount > 0}
                <div class="text-violet-300 font-medium">
                  {result.followedByFriendsCount} mutual
                </div>
              {/if}
              {#if result.followerCount > 0}
                <div>{result.followerCount.toLocaleString()} followers</div>
              {/if}
            </div>
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</div>
