---
"@okfit/ai-plugins": minor
---

## Features

* The SessionStart context prints `Run okfit as:` with the project's package manager, so agents run the right `okfit` invocation (#536)
* Skills defer to that line, point agents at the okfit MCP query tools first, and tell agents to give users okfit commands in a bash block

## Bug Fixes

* The access guard reads shell commands more strictly. It works within a 3 s time budget, reads complex globs, a `..` after a glob or variable, quoted braces, a failed `cd` and loose `apply_patch` headers, and denies when it cannot judge
* The PostToolUse validate hook uses the guard's shell reader to find the files a command wrote

## Build System

* Each hook bundle ships a licence file for the packages inlined into it
