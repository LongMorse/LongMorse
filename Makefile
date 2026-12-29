.PHONY: build test lint container test-integration hygiene

LONGMORSE_VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)

lint:
	@unformatted=$$(gofmt -l .); \
	if [ -n "$$unformatted" ]; then \
		echo "Unformatted Go files:"; \
		echo "$$unformatted"; \
		exit 1; \
	fi
	go vet ./...
	golangci-lint run ./...

test:
	go test -cover ./...
	@if [ -d web/src ]; then \
		npm run typecheck; \
	else \
		npm run typecheck:contracts; \
	fi
	npm test

build:
	@if [ -d web/src ]; then \
		LONGMORSE_VERSION="$(LONGMORSE_VERSION)" npm run build; \
	fi
	@if [ -d cmd/longmorse-tck ]; then \
		CGO_ENABLED=0 go build -o longmorse-tck ./cmd/longmorse-tck; \
		if [ -f docs/user/guide.md ] && [ -d web ]; then \
			./longmorse-tck help compile --input docs/user/guide.md --lang en --output web/dist/help/en.json; \
		fi; \
	fi
	@if [ -d cmd/longmorse ]; then \
		CGO_ENABLED=0 go build -o longmorse ./cmd/longmorse; \
	fi

container:
	podman build --build-arg LONGMORSE_VERSION="$(LONGMORSE_VERSION)" -t localhost/longmorse-core:local -f deploy/Containerfile.core .

test-integration:
	@if [ -d tests/integration ]; then \
		go test -tags=integration ./tests/integration/... && npm run test:integration; \
	else \
		echo "tests/integration not yet created"; \
	fi

hygiene:
	@bad=$$(git ls-files | xargs -r grep -nE '([/]home/[A-Za-z0-9._-]+|[/]Users/[A-Za-z0-9._-]+|C:\\Users\\[A-Za-z0-9._-]+)' || true); \
	if [ -n "$$bad" ]; then \
		echo "Disallowed local filesystem paths in tracked files:"; \
		echo "$$bad"; \
		exit 1; \
	fi
	@python3 -c 'import re, sys; \
		cf = open("deploy/Containerfile.core").read(); \
		go_cf = re.search(r"FROM\s+\S*golang:(\d+\.\d+)", cf); \
		nd_cf = re.search(r"FROM\s+\S*node:(\d+)", cf); \
		assert go_cf and nd_cf, "Missing golang/node FROM lines in deploy/Containerfile.core"; \
		expected = {"go": go_cf.group(1), "node": nd_cf.group(1)}; \
		errs = []; \
		[errs.append(f"{f}: {k}-version={v} != Containerfile {expected[k]}") \
		 for f in (".github/workflows/ci.yml", ".github/workflows/release.yml") \
		 for k, pat in (("go", r"go-version:\s*\"?(\d+\.\d+)\"?"), ("node", r"node-version:\s*\"?(\d+)\"?")) \
		 for v in re.findall(pat, open(f).read()) if v != expected[k]]; \
		errs and (print("\n".join(errs), file=sys.stderr), sys.exit(1)); \
		print("Toolchain versions aligned: go=%s, node=%s" % (expected["go"], expected["node"]))'
