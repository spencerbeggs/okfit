---
type: Decision
title: The fact graph is okfit's own contract over effect/reactivity, kept inside one folder
description: "@okfit/engine's fact graph (sources, facts, families, commits, a run log, a snapshot) is okfit's own contract with Effect's unstable effect/reactivity behind it. Four settings are fixed, nothing inside it is an Effect, failures are values, and only src/facts/ may import effect/reactivity."
tags:
  - architecture
  - performance
  - deps
sources:
  - resource: ../../packages/engine/src/facts/FactGraph.ts
    title: The graph, its fixed atom settings, the failure rules and the module-level compute stack.
  - resource: ../../packages/engine/src/facts/errors.ts
    title: FactFailure, FactCycle and FactGraphUsageError with its five reasons.
  - resource: ../../packages/engine/src/facts/snapshot.ts
    title: The snapshot of the live graph as an Effect Graph.
  - resource: ../../packages/engine/__test__/facts/registryPins.test.ts
    title: One pin per upstream behaviour the contract relies on.
  - resource: ../../packages/engine/__test__/facts/scale.test.ts
    title: The 2,000-source count and the 500-fact chain.
  - resource: ../../packages/engine/__test__/boundaries.test.ts
    title: The fact graph imports only effect, effect/reactivity and its own files.
  - resource: ../../packages/plugin/__test__/reactivityBoundary.test.ts
    title: The workspace-wide scan that confines effect/reactivity to the fact graph.
  - resource: https://github.com/spencerbeggs/okfit/issues/594
    title: The parent ticket, under epic 591.
  - resource: https://github.com/spencerbeggs/okfit/issues/611
    title: The later port of the fact graph into the effected kit.
generated:
  by: okfit/claude-code
  at: 2026-12-06T22:22:30Z
status: stable
x-okfit-integrity:
  generated:
    body: e6709cf36e13fd09
  verified:
    by: human:spencer
    at: 2026-12-06T22:28:00Z
    content: 884f3192da04cac4
verified:
  - by: human:spencer
    at: 2026-12-06T22:28:00Z
---

# The fact graph is okfit's own contract over effect/reactivity, kept inside one folder

## Context

The engine will derive many values from many inputs: a concept's projection,
a summary over all concepts, a check over both. When one input changes, only
the values that read it should be computed again, and a value that comes out
equal should stop the change from travelling further. Effect ships a reactive
registry that does this (`effect/reactivity`: `Atom`, `AtomRegistry`). Upstream
marks that module unstable. okfit needs the behaviour and cannot let an
unstable surface spread through the engine.

## Decision

`packages/engine/src/facts/` holds the fact graph. Its contract is okfit's own:
named sources, facts computed from them, families of facts keyed by a string,
commits that set sources, a run log of what was computed, and a snapshot. Effect's
`Atom` and `AtomRegistry` sit behind that contract and nothing else sees them.
The module is internal: `src/index.ts` exports nothing from it, and no engine
code uses it yet. It moves to the kit later (spencerbeggs/okfit#611, upstream
spencerbeggs/effected#1586). The parent ticket is spencerbeggs/okfit#594, under
the epic spencerbeggs/okfit#591.

- **Four settings are fixed, not options.** Sources and facts are `keepAlive`.
  Facts compare with `Equal.equals` unless a node gives its own test; an atom's
  own default is `Object.is`. Every commit runs inside `Atom.batch`. A family
  member is not `keepAlive` and is held with `registry.mount` until
  `family.remove`. Outside these, early cutoff or the memo is lost and nothing
  reports it, so the contract does not let a caller choose otherwise.
- **No Effect runs inside the graph.** Every compute, commit and read is
  synchronous. An effectful step runs outside the graph and its result is
  committed as a source.
- **Failures are values.** `get` returns a `Result`. A compute that throws,
  reads a failed fact, or closes a cycle yields a `FactFailure` that names the
  root fact. A commit never throws because a compute did. The next commit that
  changes what the fact read recovers it.
- **A failure the graph raised inside a compute wins over the return value.** A
  fact that read a failed fact stays failed even when its compute catches the
  throw, because the failure is recorded on the compute's frame. The same holds
  for a cycle and for a usage error raised inside the compute.
- **Usage errors are thrown outside a compute.** `FactGraphUsageError` has five
  reasons: `duplicate-name`, `nested-commit`, `get-inside-compute`,
  `foreign-node` and `disposed`. Inside a compute the same error becomes the
  computing fact's failure.
- **The compute stack and the commit flag are shared by every graph in the
  process.** They are module-level because `Atom.batch` state is shared by every
  registry. A commit, or a `get`, on one graph from inside another graph's
  compute is refused.
- **Families.** `family.get(key)` is allowed inside a compute and may create a
  member there. `family.remove` inside a compute is refused as `nested-commit`.
  A family's name shares the one namespace of sources and facts.
- **Only `src/facts/` imports `effect/reactivity`.** A scan over every
  workspace member's `src/` in `@okfit/plugin`'s tests enforces it, with
  `scratchpad` left out as the probe workspace. The folder itself imports only
  `effect`, `effect/reactivity` and its own files, which the engine's
  `boundaries.test.ts` enforces. `registryPins.test.ts` pins each upstream
  behaviour the contract relies on, so an Effect upgrade that changes one fails
  there by name.

## Alternatives rejected

- **A hand-rolled graph.** It would take about 500 lines, and every semantic
  and every bug would be okfit's own. Effect already tracks reads, batches
  commits and cuts off equal values, and a probe showed it does so for okfit's
  needs. The contract keeps this open: if the registry's semantics stop fitting,
  a hand-rolled core can replace it behind the same contract.
- **Atoms used directly from engine code.** An API built for user interfaces,
  and unstable, would reach every source and check, and any caller that forgot
  one of the four settings would lose cutoff or the memo with nothing to say so.
- **A kit package first.** The first slice must not wait on a cross-repository
  loop. The fact graph is a folder in the engine now, and the port is the later
  ticket above.

## Consequences

Each of these is a known edge, stated as the code stands.

- The registry computes a family member as soon as the family retains it, so a
  first `family.get` appears in the run log.
- A removed family member leaves the registry on its next scheduler turn, so a
  snapshot taken at once can still show it.
- A cycle's path names facts by name. A family member appears under the family's
  name, and the failure's own `key` carries the member's key.
- A cold first read of a chain roughly 900 or more facts deep ends as a
  `FactFailure` whose cause is a `RangeError` (stack overflow). There is no depth
  guard. okfit's chains are a handful of facts deep, and `scale.test.ts`
  exercises 500.
- Measured, by count: with 2,000 sources and one family member per source, a
  commit that changes one projected value recomputes exactly 2 facts, the member
  and the summary over all of them (`scale.test.ts`).
- Effect 4.2.1 adds `AtomRegistry.has` and changes nothing the contract relies
  on. After any Effect bump, run the pins.
- The module is internal, so its shape can change until the kit port.
