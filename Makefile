# Developer entry points. Every target wraps a package.json script, so CI and
# `make` run the same commands. Requires GNU make, Node 24 and pnpm (see mise.toml).
#
# When mise is installed, commands run through `mise exec` so the pinned Node is
# used regardless of the shell's global Node.

SHELL := /bin/bash
.DEFAULT_GOAL := help

MISE := $(shell command -v mise 2>/dev/null)
RUN := $(if $(MISE),mise exec --,)
PNPM := $(RUN) pnpm

# Folders scanned by `make secrets-scan` (acceptance check). ~/.kube is left out
# on purpose: it holds the user's own kubeconfigs and kubectl's caches. Narrow
# SCAN_DIRS to the extension's folder if other kubeconfigs live in the Freelens data.
ifeq ($(shell uname -s),Darwin)
FREELENS_DATA ?= $(HOME)/Library/Application Support/Freelens
else
FREELENS_DATA ?= $(HOME)/.config/Freelens
endif
SCAN_DIRS ?= "$(FREELENS_DATA)"
SECRET_PATTERN := client-key-data|client-certificate-data|BEGIN RSA PRIVATE|BEGIN EC PRIVATE|BEGIN PRIVATE KEY|refresh_token|"secret"

.PHONY: help setup install build dev test typecheck lint lint-fix knip check verify pack clean clean-all secrets-scan

help: ## Show this help
	@grep -hE '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  \033[36m%-14s\033[0m %s\n", $$1, $$2}'

setup: ## Install pinned tools (mise) and dependencies
	@if [ -n "$(MISE)" ]; then mise install; else echo "mise not found: make sure Node 24 is on PATH"; fi
	$(RUN) corepack enable
	$(PNPM) install --frozen-lockfile

install: ## Install dependencies from the lockfile
	$(PNPM) install --frozen-lockfile

build: ## Build dist/ (renderer, main, helper)
	$(PNPM) build

dev: ## Rebuild on change (install the extension from this folder once)
	$(PNPM) dev

test: ## Run unit tests
	$(PNPM) test

typecheck: ## Type-check sources, tests, tooling and environments
	$(PNPM) type:check

lint: ## Biome check
	$(PNPM) biome:check

lint-fix: ## Biome check with fixes
	$(PNPM) biome:fix

knip: build ## Unused files and dependencies (needs a build)
	$(PNPM) knip:check

check: typecheck lint knip ## Type check, lint and knip

verify: build test typecheck lint knip ## Everything CI runs, in one go

pack: ## Build an installable tarball (bumps the prerelease version)
	$(PNPM) pack:dev

clean: ## Remove dist/
	$(PNPM) clean

clean-all: ## Remove dist/, generated declarations, node_modules and tarballs
	$(PNPM) clean:all

secrets-scan: ## Acceptance: no secret material in the Freelens data (SCAN_DIRS)
	@echo "Scanning: $(SCAN_DIRS)"
	@found=$$(grep -rlE '$(SECRET_PATTERN)' $(SCAN_DIRS) 2>/dev/null); \
	if [ -n "$$found" ]; then echo "Possible secrets in:"; echo "$$found"; exit 1; else echo "OK: nothing found"; fi
