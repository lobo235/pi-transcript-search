# Every target wraps an npm script; the npm scripts are the contract, this is the convenience.
# CI (.github/workflows/) calls the npm scripts directly, so a target here is never load-bearing.

NPM ?= npm

.PHONY: help install test typecheck smoke check-pack harness warm-index release

help: ## List the targets
	@grep -hE '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-14s %s\n", $$1, $$2}'

install: ## Install dependencies (npm ci, from the lock)
	$(NPM) ci

test: ## typecheck + the unit suite + the load smoke (what CI runs)
	$(NPM) test

typecheck: ## tsc --noEmit
	$(NPM) run typecheck

smoke: ## Load ./src/index.ts through pi's jiti transform
	$(NPM) run smoke

check-pack: ## Assert the published tarball carries what it needs
	$(NPM) run check-pack

harness: ## The integration harness: the real tool over this host's real transcripts
	$(NPM) run harness

warm-index: ## Pre-build the shared host index so the first session does not pay a cold build
	$(NPM) run warm-index

release: ## Tag and push V=x.y.z (the tag is what publishes to npm). The tree must be clean.
	@test -n "$(V)" || { echo "usage: make release V=x.y.z" >&2; exit 2; }
	@test -z "$$(git status --porcelain)" || { echo "uncommitted changes:" >&2; git status --short >&2; exit 1; }
	@test "$$(node -p "require('./package.json').version")" = "$(V)" || { echo "package.json is not $(V)" >&2; exit 1; }
	git tag "v$(V)"
	git push origin main "v$(V)"