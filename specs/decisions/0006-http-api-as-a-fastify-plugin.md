---
status: accepted
date: 2026-12-21
supersedes: []
superseded_by:
governs:
  - specs/api/http.md
---

# 0006: Ship the HTTP API as a Fastify plugin, not a framework-neutral handler

## Question

What shape does `gitsheets-api` take: a framework-neutral `(Request) => Promise<Response>` handler, as the first design had it, or a plugin for one framework?

## Constraints

- Contracts and sheet schemas are JSON Schema.
- The API needs an OpenAPI document, a home for `authorize`, and a mount at a prefix.
- Edge runtimes without Node request objects are out of scope; the hosted service runs on Kubernetes.

## Options

### A: A Fastify plugin, registered at a prefix

- **Buys:** Fastify validates and serializes from JSON Schema, OpenAPI comes from its swagger plugin, an encapsulated plugin at a prefix is the mount, and hooks give `authorize` a home. It is the house stack. It mounts in any Node or Bun server through `fastify.routing(req, res)`.
- **Costs:** Rules out runtimes without Node request objects (edge workers). `fastify` becomes a peer dependency of the host.

### B: A framework-neutral `(Request) => Promise<Response>` handler

- **Buys:** Runs anywhere a Web `Request` does, edge workers included.
- **Costs:** Not stated in the sources beyond giving up what A buys.

## Choice

A. The only runtimes it rules out are ones the project owner had already ruled out, and it supplies schema validation, OpenAPI, the prefix mount and the `authorize` hook directly.

- B lost because its one advantage, edge runtimes, was not needed.

Consequences: `fastify` `^5` is a peer dependency; the plugin is encapsulated, not wrapped with `fastify-plugin`, so it can be registered twice at two prefixes; `Authorize` takes a `FastifyRequest` instead of a Web `Request`; adapters mount it in Node, Express, Connect and Vite ([0005](0005-api-mounted-through-fastify-routing.md)).

Decided by the project owner on 2026-12-20, merged 2026-12-21. This record was written after the fact, on 2026-12-25, from `plans/gitsheets-api-spec.md` ("A Fastify plugin, decided by the author on 2026-12-20") and pull request #397.

## Revisit if

- An edge runtime without Node request objects becomes a deployment target.
