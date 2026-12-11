# Contributing to LongMorse

Thank you for your interest in contributing to LongMorse.

## Policy on LLM Usage

LongMorse was initially created by a human directing an LLM agent, intending that the resulting work is comprehensible and maintainable by humans as well as LLM agents.

1. A human is always responsible for every contribution. By offering any form of contribution to LongMorse, you are offering to respond as a human to any requests. Your responsibility is not limited to the code; every interaction in a pull request is a form of contribution, and your commitment to personal responsibility includes every form of interaction in a pull request, issue, or any other project artifact.
2. Autonomous agents are strictly prohibited from contributing or interacting in any way.
3. Humans are welcome to use LLMs as tools, should disclose that they used LLMs, and are not required or requested to disclose which LLM brand or model was used.

If you use an LLM agent, do not use LLM agent Co-Authored-By tags in commit messages. In this project, they are interpreted as a disclaimer of human authorship, and thereby violate rule 1. 

## Standards & Engineering Discipline

All code and tests follow [Engineering Standards & Testing Strategy](docs/plans/engineering-standards.md):

* **Formatting & Static Checks:** All Go changes must pass `gofmt -l`, `go vet ./...`, and `golangci-lint run` (`.golangci.yml` v2). Every `//nolint` directive must specify the linter and an explanation.
* **Documentation:** New features should have a design document in `docs/designs/` following the pattern of existing documentation. If you use an LLM tool to build documentation, the documentation *may* include documentation of what LLM tools you use, but no such disclosure reduces the requirement for human understanding.
* **Two-Stage Testing:** Fast offline unit tests (`make test`, with network `fetch` blocked in TypeScript unit tests) must pass before running build-tagged integration suites (`make test-integration`).
* **Storage Portability:** Keep all SQL inside `internal/store/sqlite/` behind narrow repository interfaces in `internal/store`. The 80/20 SQL migration column-naming check in CI is intentionally an 80/20 developer and AI-agent aid to catch accidental plaintext secret columns early; it is not formal verification and does not replace code review.
* **Accessibility (WCAG 2):** Target WCAG 2 Level A (required) and Level AA (desired). Maintain keyboard parity, >= 4.5:1 text contrast (>= 3:1 controls) across light/dark themes, 200% zoom reflow, and never attach `aria-live` to active CW transcripts where speech synthesis would collide with Morse audio.

## Documentation Layout & Public-Repo Hygiene

* `docs/designs/` holds architectural and contract specifications.
* `docs/plans/` holds concrete implementation, testing, and deployment plans.
* Keep private plugin names, private upstream URLs, internal codenames, and local filesystem paths out of all tracked files and documentation.

## Before Submitting a Pull Request

Run the local checks from the repository root:

```sh
make lint
make test
make hygiene
```

### Copyright and License

By offering a contribution, you are affirmatively declaring that you have all rights necessary, including but not limited to copyright, to make the contribution under the terms of the project [MIT license](LICENSE).

No copyright statments are to be added within code files. If you disagree with this decisions, do not contribute to LongMorse.
