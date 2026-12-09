# iris-graph

Interactive 2D/3D WebGL explorer for Nostr's decentralized web of trust, live at [graph.iris.to](https://graph.iris.to).

## Architecture

- **Web Worker CSR graph engine** (`src/worker/compactGraph.ts`): decodes v2–v5 `nostr-social-graph` binary snapshots into compact TypedArray CSR structures with flat `Int32Array` distance tables, keeping UI interaction non-blocking even on the full 450k+ user Nostr graph.
- **3D/2D WebGL visualizer & layout worker** (`src/cards/NetworkGraph.svelte`, `src/graph/webglRenderer.ts`, `src/graph/layoutWorker.ts`, `src/graph/gridRepulsion.ts`): runs Louvain community detection and Cloud-in-Cell Particle-Mesh / Barnes-Hut force-directed layout in a dedicated Web Worker.
- **Graph datasets**: ships an expanded binary v5 snapshot (`public/social-graph-expanded.bin`, 120k users / ~1M follows) refreshed via `pnpm run snapshot:refresh`, plus one-click loading of the full live signed Hashtree snapshot (`social-graph-v4.bin` and `profile-data.json`) via `nostr-social-graph/hashtreeSnapshot`.

## Development

```sh
pnpm install
pnpm run dev        # local Vite dev server
pnpm test           # Vitest unit tests
pnpm run check      # svelte-check typechecking
pnpm run build      # production build to dist/
pnpm run e2e        # Playwright browser E2E suite
```

## Profile search index

To point search at a Hashtree profile index, set `VITE_PROFILE_SEARCH_INDEX=nhash1...` (and optionally `VITE_BLOSSOM_SERVERS=url1,url2`).

## Release

To test, build, verify through a fresh native Iris Drive profile, and publish to both Hashtree (`graph`) and Cloudflare Pages (`graph.iris.to`):

```sh
pnpm run release:site
```

To publish to the Hashtree `graph` tree only:

```sh
pnpm run release:hashtree
```

`IRIS_NATIVE_RELEASE_GATE`, `IRIS_DRIVE_BIN`, and `HTREE_BIN` are auto-discovered from sibling `../iris-apps`, `/Applications/Iris Drive.app`, and `~/.cargo/bin/htree` when unset (explicit env vars override them). Use `--dry-run` to preview the release plan without executing it.

## Related

- Core TS/Rust library, crawler, and server: [nostr-social-graph](https://github.com/mmalmi/nostr-social-graph)
