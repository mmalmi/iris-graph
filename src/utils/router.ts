import { readable } from "svelte/store";

export type NavigationType = "PUSH" | "REPLACE" | "POP";

export interface RouteState {
  pathname: string;
  key: string;
  navigationType: NavigationType;
  paramSelectedUser: string | undefined;
  paramTopicTag: string | undefined;
  paramClusterId: number | undefined;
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

export function extractClusterId(appPath: string): number | undefined {
  const trimmed = appPath.replace(/^\/+|\/+$/g, "");
  if (!trimmed) return undefined;
  const parts = trimmed.split("/");
  if (parts.length !== 2 || parts[0].toLowerCase() !== "c" || !/^\d+$/.test(parts[1])) {
    return undefined;
  }
  const id = Number(parts[1]);
  return Number.isSafeInteger(id) && id >= 0 ? id : undefined;
}

export function encodeClusterRoutePath(clusterId: number): string {
  return Number.isSafeInteger(clusterId) && clusterId >= 0 ? `/c/${clusterId}` : "/";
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
  return {
    pathname,
    key,
    navigationType,
    paramSelectedUser: extractSelectedUser(pathname),
    paramTopicTag: extractTopicTag(pathname),
    paramClusterId: extractClusterId(pathname),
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

export function navigate(to: string | number, options?: { replace?: boolean }): void {
  if (typeof window === "undefined") return;
  if (typeof to === "number") {
    window.history.go(to);
    return;
  }
  const normalized = to.startsWith("/") ? to : `/${to}`;
  const fullUrl = routerHref(normalized);
  const replace = Boolean(options?.replace);
  const key = replace ? currentRoute.key : nextRouteKey();
  try {
    if (replace) {
      window.history.replaceState({ __irisRouteKey: key }, "", fullUrl);
    } else {
      window.history.pushState({ __irisRouteKey: key }, "", fullUrl);
    }
  } catch {
    // ignore
  }
  emitRoute({
    pathname: normalized,
    key,
    navigationType: replace ? "REPLACE" : "PUSH",
    paramSelectedUser: extractSelectedUser(normalized),
    paramTopicTag: extractTopicTag(normalized),
    paramClusterId: extractClusterId(normalized),
  });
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
