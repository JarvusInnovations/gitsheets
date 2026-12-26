---
status: accepted
date: 2026-12-21
supersedes: []
superseded_by:
governs:
  - specs/api/http.md
---

# 0005: Mount the HTTP API in the host's server through `fastify.routing`

## Question

How do the `gitsheets-api` adapters put the Fastify plugin inside a host server that is not Fastify: Vite's dev server, Express, Connect or plain `node:http`?

## Constraints

- The API is a Fastify plugin registered at a prefix.
- The Vite dev server must serve it, including streamed `multipart/form-data` uploads.
- Whether a mounted handler would work was unverified when the spec was written; it was made the first validation item (the falsifier) of the read half.

## Options

### A: Mount as a handler, passing requests under the prefix to `fastify.routing(req, res)`

- **Buys:** The plugin runs inside the host's own server, and Fastify gets the host's own Node request, so `request.socket.remoteAddress` is the peer's address in every adapter.
- **Costs:** Depends on `fastify.routing` working inside other servers. Building it showed two caveats: a host that mounts at a path strips `req.url`, and a host body parser ahead of the mount drains the stream.

### B: Proxy to a standalone Fastify server on a loopback port

- **Buys:** Named fallback if A failed. Not otherwise weighed in the sources.
- **Costs:** Not stated in the sources.

### C: Build the instance with `serverFactory` around the host's server

- **Buys:** Named fallback if A failed. Not otherwise weighed in the sources.
- **Costs:** Not stated in the sources.

## Choice

A. The falsifier passed: a Fastify 5 instance with one encapsulated plugin at a prefix mounted through `fastify.routing(req, res)` in Vite's dev server, Express and a `node:http` chain, with a 5 MiB streamed multipart part arriving intact. Neither fallback was needed. Why A was the first choice ahead of B and C: reason not recorded.

- B and C were kept only as fallbacks; the sources say which of the two would be chosen was "a decision for that point", which never came.

Consequences: the adapter restores `req.originalUrl` for hosts that mount at a path, and answers `400` `request_invalid` itself when a host body parser has drained the stream; the spec tells hosts not to consume a body before the adapter does.

Decided by the project owner. This record was written after the fact, on 2026-12-25, from pull request #397 ("The mount question is answered: it works"; "Not verified") and `plans/gitsheets-api-read.md` (Validation and Notes).

## Revisit if

- A host the API must support cannot hand Fastify its raw Node request and response.
- A future Fastify release changes `fastify.routing` so the falsifier's tests fail.
