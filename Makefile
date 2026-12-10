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
# by default: it holds the user's own kubeconfigs, with their own secrets. Pass
# SCAN_KUBE=1 to add it when it has none. Narrow SCAN_DIRS to the extension's
# folder if other kubeconfigs live in the Freelens data.
UNAME := $(shell uname -s)
ifeq ($(UNAME),Darwin)
FREELENS_DATA ?= $(HOME)/Library/Application Support/Freelens
else ifneq ($(filter MINGW% MSYS% CYGWIN%,$(UNAME)),)
FREELENS_DATA ?= $(APPDATA)/Freelens
else
FREELENS_DATA ?= $(HOME)/.config/Freelens
endif
SCAN_DIRS ?= "$(FREELENS_DATA)"
ifeq ($(SCAN_KUBE),1)
SCAN_DIRS += "$(HOME)/.kube"
endif
SECRET_PATTERN := client-key-data|client-certificate-data|BEGIN RSA PRIVATE|BEGIN EC PRIVATE|BEGIN PRIVATE KEY|refresh_token|"secret"
# The extension's own files are also checked for a token. A bare "token" is not
# searched in the rest of the data folder, where Chromium names files after it.
EXTENSION_DIRS := "$(FREELENS_DATA)/extension_data" "$(FREELENS_DATA)/extension-store/freelens-aks-extension"
TOKEN_PATTERN := (^|[[:space:]])token:|"access_?[tT]oken"|"refresh_?[tT]oken"|"id_?[tT]oken"
# Skipped: installed extension bundles and Chromium's caches of them, whose code
# names the patterns, and kubectl's discovery caches, which list the `secrets` kind.
SCAN_EXCLUDES := --exclude-dir=extensions --exclude-dir=Cache --exclude-dir="Code Cache" --exclude-dir=discovery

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

secrets-scan: ## Acceptance: no secret material in the Freelens data (SCAN_DIRS; SCAN_KUBE=1 adds ~/.kube)
	@echo "Scanning: $(SCAN_DIRS)"
	@found=$$( { grep -rlE $(SCAN_EXCLUDES) '$(SECRET_PATTERN)' $(SCAN_DIRS); grep -rlE '$(TOKEN_PATTERN)' $(EXTENSION_DIRS); } 2>/dev/null | sort -u); \
	if [ -n "$$found" ]; then echo "Possible secrets in:"; echo "$$found"; exit 1; else echo "OK: nothing found"; fi
