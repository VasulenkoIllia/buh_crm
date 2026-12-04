/**
 * The CRM's previous address (`docker-compose.old-domain.yml`), held to the routes it names.
 *
 * Nothing runs that file in the suite, and a route renamed next year would turn the old address's
 * unsubscribe link into a redirect without a single failure: a mail provider's one-click POST would
 * then meet a 307 it may not follow, and a client's opt-out would be lost in silence. So the paths
 * it serves directly are read out of it and looked up in the route inventory, which
 * `access-parity.test.ts` keeps true to the running app.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import inventory from "./route-inventory.json" with { type: "json" };

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const oldDomain = read("docker-compose.old-domain.yml");
const main = read("docker-compose.yml");

/** `traefik.http.<key>=<value>` labels of a compose file, as a map */
function labels(compose: string): Map<string, string> {
  const out = new Map<string, string>();
  // a file that writes its labels another way reads as empty, and every expectation below says so
  for (const m of compose.matchAll(/^\s*- "traefik\.http\.([^=]+)=(.*)"$/gm))
    out.set(m[1], m[2]);
  return out;
}

const old = labels(oldDomain);
const routes = inventory as Array<{ method: string; url: string; access: string }>;

describe("the old address", () => {
  const rule = old.get("routers.buh-crm-old-machines.rule") ?? "";

  it("serves its unsubscribe paths directly, and they are public routes that take a POST", () => {
    const prefixes = [...rule.matchAll(/PathPrefix\(`([^`]+)`\)/g)].map((m) => m[1]);
    expect(prefixes).toEqual(["/api/mailouts/unsubscribe/"]);
    const served = routes.filter((r) => r.url.startsWith(prefixes[0]));
    expect(served.map((r) => r.method)).toContain("POST");
    expect(served.every((r) => r.access === "anonymous")).toBe(true);
  });

  it("serves Stripe's webhook directly, a public POST route", () => {
    const paths = [...rule.matchAll(/\bPath\(`([^`]+)`\)/g)].map((m) => m[1]);
    expect(paths).toEqual(["/api/stripe/webhook"]);
    expect(routes).toContainEqual(
      expect.objectContaining({ method: "POST", url: paths[0], access: "anonymous" }),
    );
  });

  it("serves them ahead of the redirect, whatever the domains' lengths", () => {
    const priority = (router: string) => Number(old.get(`routers.${router}.priority`));
    expect(priority("buh-crm-old-machines")).toBeGreaterThan(priority("buh-crm-old"));
    expect(priority("buh-crm-old")).toBeGreaterThan(0);
  });

  it("sends everything else to APP_DOMAIN with a redirect a browser does not keep", () => {
    expect(old.get("middlewares.buh-crm-old-to-new.redirectregex.regex")).toBe(
      "^https?://[^/]+/(.*)$$",
    );
    expect(old.get("middlewares.buh-crm-old-to-new.redirectregex.replacement")).toBe(
      "https://${APP_DOMAIN}/$${1}",
    );
    expect(old.get("middlewares.buh-crm-old-to-new.redirectregex.permanent")).toBe("false");
    expect(old.get("routers.buh-crm-old.middlewares")).toBe("buh-crm-old-to-new");
  });

  it("never redirects APP_DOMAIN itself, so a move undone in .env cannot loop", () => {
    expect(old.get("routers.buh-crm-old.rule")).toMatch(/&& !Host\(`\$\{APP_DOMAIN\}`\)$/);
  });

  it("goes to the app's own service, through the entrypoint and resolver the main address uses", () => {
    const mainLabels = labels(main);
    expect(mainLabels.has("services.buh-crm.loadbalancer.server.port")).toBe(true);
    for (const router of ["buh-crm-old", "buh-crm-old-machines"]) {
      expect(old.get(`routers.${router}.service`)).toBe("buh-crm");
      expect(old.get(`routers.${router}.entrypoints`)).toBe(
        mainLabels.get("routers.buh-crm.entrypoints"),
      );
      expect(old.get(`routers.${router}.tls.certresolver`)).toBe(
        mainLabels.get("routers.buh-crm.tls.certresolver"),
      );
    }
  });
});
