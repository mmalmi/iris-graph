import { readable } from "svelte/store";

export type NavigationType = "PUSH" | "REPLACE" | "POP";

export interface RouteState {
  pathname: string;
  key: string;
  navigationType: NavigationType;
  paramSelectedUser: string | undefined;
  paramTopicTag: string | undefined;
  paramClusterId: number | undefined;
  paramBridge: { a: number; b: number } | undefined;
}

const RAW_BASE = (import.meta.env.BASE_URL || "/").replace(/\/+$/, "");

let keyCounter = 0;
function nextRouteKey(): string {
  keyCounter += 1;
  return `r-${Date.now().toString(36)}-${keyCounter}`;
}

export function routerHref(appPath: string): string {
  const normalized = appPath.startsWith("/") ? appPath : `/${appPath}`;
  if (!RAW_BASE) return normalized;
  return normalized === "/" ? `${RAW_BASE}/` : `${RAW_BASE}${normalized}`;
}

function stripBase(rawPathname: string): string {
  let path = rawPathname || "/";
  if (RAW_BASE && (path === RAW_BASE || path.startsWith(`${RAW_BASE}/`))) {
    path = path.slice(RAW_BASE.length) || "/";
  }
  return path.startsWith("/") ? path : `/${path}`;
}

export function extractSelectedUser(appPath: string): string | undefined {
  const trimmed = appPath.replace(/^\/+|\/+$/g, "");
  if (!trimmed || trimmed.includes("/")) return undefined;
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

export function extractTopicTag(appPath: string): string | undefined {
  const trimmed = appPath.replace(/^\/+|\/+$/g, "");
  if (!trimmed) return undefined;
  const parts = trimmed.split("/");
  if (parts.length !== 2 || parts[0].toLowerCase() !== "t" || !parts[1]) return undefined;
  let decoded = parts[1];
  try {
    decoded = decodeURIComponent(parts[1]);
  } catch {
    // keep raw segment
  }
  const clean = decoded
    .trim()
    .replace(/^#+/, "")
    .replace(/[\s,.;:!?()[\]{}"'`]+$/g, "")
    .toLowerCase();
  return clean || undefined;
}

export function encodeTopicRoutePath(rawTag: string): string {
  const clean = rawTag
    .trim()
    .replace(/^#+/, "")
    .replace(/[\s,.;:!?()[\]{}"'`]+$/g, "")
    .toLowerCase();
  return clean ? `/t/${encodeURIComponent(clean)}` : "/";
}

export function readClusterIdFromHistoryState(state: unknown): number | undefined {
  if (!state || typeof state !== "object") return undefined;
  const raw = (state as Record<string, unknown>).__irisClusterId;
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
}

export function readBridgeFromHistoryState(state: unknown): { a: number; b: number } | undefined {
  if (!state || typeof state !== "object") return undefined;
  const raw = (state as Record<string, unknown>).__irisBridge;
  if (!Array.isArray(raw) || raw.length !== 2) return undefined;
  const [a, b] = raw;
  if (
    typeof a === "number" &&
    typeof b === "number" &&
    Number.isSafeInteger(a) &&
    Number.isSafeInteger(b) &&
    a >= 0 &&
    b >= 0 &&
    a !== b
  ) {
    return a < b ? { a, b } : { a: b, b: a };
  }
  return undefined;
}

function readWindowRoute(navigationType: NavigationType): RouteState {
  if (typeof window === "undefined") {
    return {
      pathname: "/",
      key: "ssr",
      navigationType,
      paramSelectedUser: undefined,
      paramTopicTag: undefined,
      paramClusterId: undefined,
      paramBridge: undefined,
    };
  }
  const pathname = stripBase(window.location.pathname);
  const existingKey =
    window.history.state && typeof window.history.state.__irisRouteKey === "string"
      ? (window.history.state.__irisRouteKey as string)
      : null;
  let key = existingKey;
  if (!key) {
    key = nextRouteKey();
    try {
      window.history.replaceState(
        { ...(window.history.state && typeof window.history.state === "object" ? window.history.state : {}), __irisRouteKey: key },
        "",
        window.location.href
      );
    } catch {
      // ignore restricted history environments
    }
  }
  const paramSelectedUser = extractSelectedUser(pathname);
  const paramTopicTag = extractTopicTag(pathname);
  const paramBridge =
    !paramSelectedUser && !paramTopicTag && pathname === "/"
      ? readBridgeFromHistoryState(window.history.state)
      : undefined;
  const paramClusterId =
    !paramSelectedUser && !paramTopicTag && !paramBridge && pathname === "/"
      ? readClusterIdFromHistoryState(window.history.state)
      : undefined;
  return {
    pathname,
    key,
    navigationType,
    paramSelectedUser,
    paramTopicTag,
    paramClusterId,
    paramBridge,
  };
}

let currentRoute: RouteState = readWindowRoute("POP");
const routeListeners = new Set<(state: RouteState) => void>();

function emitRoute(next: RouteState): void {
  currentRoute = next;
  for (const fn of routeListeners) fn(next);
}

if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => {
    emitRoute(readWindowRoute("POP"));
  });
}

export const router = readable<RouteState>(currentRoute, (set) => {
  set(currentRoute);
  routeListeners.add(set);
  return () => {
    routeListeners.delete(set);
  };
});

export function getRouteState(): RouteState {
  return currentRoute;
}

export function navigate(
  to: string | number,
  options?: { replace?: boolean; clusterId?: number; bridge?: { a: number; b: number } }
): void {
  if (typeof window === "undefined") return;
  if (typeof to === "number") {
    window.history.go(to);
    return;
  }
  const normalized = to.startsWith("/") ? to : `/${to}`;
  const fullUrl = routerHref(normalized);
  const replace = Boolean(options?.replace);
  const key = replace ? currentRoute.key : nextRouteKey();
  const paramSelectedUser = extractSelectedUser(normalized);
  const paramTopicTag = extractTopicTag(normalized);
  const rawBridge = options?.bridge;
  const paramBridge =
    !paramSelectedUser &&
    !paramTopicTag &&
    normalized === "/" &&
    rawBridge &&
    Number.isSafeInteger(rawBridge.a) &&
    Number.isSafeInteger(rawBridge.b) &&
    rawBridge.a >= 0 &&
    rawBridge.b >= 0 &&
    rawBridge.a !== rawBridge.b
      ? rawBridge.a < rawBridge.b
        ? { a: rawBridge.a, b: rawBridge.b }
        : { a: rawBridge.b, b: rawBridge.a }
      : undefined;
  const paramClusterId =
    !paramSelectedUser &&
    !paramTopicTag &&
    !paramBridge &&
    normalized === "/" &&
    typeof options?.clusterId === "number" &&
    Number.isSafeInteger(options.clusterId) &&
    options.clusterId >= 0
      ? options.clusterId
      : undefined;
  const historyState: Record<string, unknown> = paramBridge
    ? { __irisRouteKey: key, __irisBridge: [paramBridge.a, paramBridge.b] }
    : paramClusterId !== undefined
      ? { __irisRouteKey: key, __irisClusterId: paramClusterId }
      : { __irisRouteKey: key };
  try {
    if (replace) {
      window.history.replaceState(historyState, "", fullUrl);
    } else {
      window.history.pushState(historyState, "", fullUrl);
    }
  } catch {
    // ignore
  }
  emitRoute({
    pathname: normalized,
    key,
    navigationType: replace ? "REPLACE" : "PUSH",
    paramSelectedUser,
    paramTopicTag,
    paramClusterId,
    paramBridge,
  });
}

/**
 * Push a history-backed cluster card entry while keeping the URL cleanly at `/`
 * (cluster IDs are local to the active viewpoint/graph rather than shareable absolute URLs).
 */
export function navigateToCluster(clusterId: number, options?: { replace?: boolean }): void {
  if (!Number.isSafeInteger(clusterId) || clusterId < 0) return;
  navigate("/", { ...options, clusterId });
}

export function navigateToBridge(
  clusterA: number,
  clusterB: number,
  options?: { replace?: boolean }
): void {
  if (
    !Number.isSafeInteger(clusterA) ||
    !Number.isSafeInteger(clusterB) ||
    clusterA < 0 ||
    clusterB < 0 ||
    clusterA === clusterB
  ) {
    return;
  }
  navigate("/", { ...options, bridge: { a: clusterA, b: clusterB } });
}

export function routeLink(node: HTMLAnchorElement, appPath?: string) {
  let currentPath = appPath;

  const onClick = (e: MouseEvent) => {
    if (
      e.defaultPrevented ||
      e.button !== 0 ||
      e.metaKey ||
      e.ctrlKey ||
      e.shiftKey ||
      e.altKey ||
      (node.target && node.target !== "_self")
    ) {
      return;
    }
    const targetPath = currentPath ?? stripBase(new URL(node.href, window.location.href).pathname);
    e.preventDefault();
    navigate(targetPath);
  };

  node.addEventListener("click", onClick);
  return {
    update(nextPath?: string) {
      currentPath = nextPath;
    },
    destroy() {
      node.removeEventListener("click", onClick);
    },
  };
}
