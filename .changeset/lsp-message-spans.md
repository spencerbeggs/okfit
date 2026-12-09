---
"@okfit/lsp": minor
---

## Features

### A span per request and notification

When OTLP export is on, `okfit-lsp` now opens one span for each LSP message it handles, so a trace shows which method caused the work and how long it took.

- Every request (`initialize`, `shutdown`, hover, definition, references, document links, code actions, inlay hints, `workspace/symbol`, `workspace/executeCommand`, `okfit/concepts`) runs under an `effected.lsp.LspTrace.request` span.
- Every notification except `textDocument/didChange` runs under an `effected.lsp.LspTrace.notification` span that covers the work it causes. The folder resolution on `textDocument/didOpen` is now a child of that span.
- Each span is a server span carrying one attribute, `effected.lsp.method`. Nothing from a message's parameters is recorded.
- A failed handler ends its span failed, with `error.type` set.

`textDocument/didChange` opens no span, so a keystroke still adds no root. A debounced revalidate stays a root `Engine.dispatch` whichever message scheduled it. With no `OTEL_*` endpoint set, nothing changes.

If a dashboard or alert assumed every root span from `okfit-lsp` is an `Engine.dispatch`, update it: the message spans are roots too. `OKFIT_TRACE_LEVEL=error` still exports no spans.
