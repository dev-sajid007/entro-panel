import { useEffect, useState } from "react";

/** A small hash router: the API serves no HTML routes, so client paths live after `#`. */
export type Route =
  | { readonly page: "overview" }
  | { readonly page: "instances" }
  | { readonly page: "new-instance" }
  | { readonly page: "instance"; readonly id: string }
  | { readonly page: "cluster" }
  | { readonly page: "settings" }
  | { readonly page: "not-found" };

export function parseRoute(hash: string): Route {
  const path = hash.replace(/^#/, "") || "/";
  if (path === "/") return { page: "overview" };
  if (path === "/instances") return { page: "instances" };
  if (path === "/instances/new") return { page: "new-instance" };
  const instance = /^\/instances\/([0-9a-f-]{36})$/i.exec(path);
  if (instance) return { page: "instance", id: instance[1]! };
  if (path === "/cluster") return { page: "cluster" };
  if (path === "/settings") return { page: "settings" };
  return { page: "not-found" };
}

export function href(path: string): string {
  return `#${path}`;
}

export function navigate(path: string) {
  window.location.hash = path;
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const update = () => {
      setRoute(parseRoute(window.location.hash));
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  return route;
}
