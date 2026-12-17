.PHONY: help setup dev desktop desktop-reset desktop-dev sandbox-image build lint lint-fix format typecheck test check doctor clean

SHELL := /usr/bin/env bash
.DEFAULT_GOAL := help

help: ## Show available Horizon tasks
	@awk 'BEGIN {FS = ":.*##"; printf "\nHorizon Open-Source Harness\n\nUsage:\n  make <target>\n\nTargets:\n"} /^[a-zA-Z0-9_-]+:.*?##/ { printf "  %-14s %s\n", $$1, $$2 }' $(MAKEFILE_LIST)

doctor: ## Check local toolchain prerequisites (Node 22+, npm, git)
	@echo "Checking Horizon toolchain..."
	@node -e 'const major = Number(process.versions.node.split(".")[0]); if (major < 22) { console.error("Node 22+ required, found " + process.version); process.exit(1); } console.log("node:", process.version);'
	@echo "npm: $$(npm -v)"
	@echo "git: $$(git --version)"

setup: doctor ## Install dependencies across all workspaces
	npm install

dev: ## Start the Horizon Workbench UI on http://localhost:5173
	npm run dev

desktop: ## Build all workspaces and open the Horizon desktop app
	npm run build
	npm --workspace @horizon/desktop run start

desktop-reset: ## Clear persisted local desktop workspace state for a fresh onboarding run
	rm -rf "$$HOME/Library/Application Support/@horizon/desktop/control-plane"

desktop-dev: ## Open the desktop app against the live dev server (run `make dev` first)
	npm --workspace @horizon/desktop run dev

sandbox-image: ## Build the full Horizon sandbox container image (Node 22, Python 3.12, Chromium, Xvfb)
	docker build -t horizon-sandbox:py312-node22 -f packages/sandbox/docker/Dockerfile packages/sandbox/docker

build: ## Build all packages and the Workbench production bundle
	npm run build

lint: ## Run Biome static lint & formatting checks
	npm run lint

lint-fix: ## Apply safe Biome lint & format fixes
	npm run lint:fix

format: ## Format repository files with Biome
	npm run format

typecheck: ## Run strict TypeScript typechecking across all workspaces
	npm run typecheck

test: ## Run unit and contract tests, including isolated Python replay
	docker image inspect python:3.12-slim >/dev/null 2>&1 || docker pull python:3.12-slim
	npm run test

check: lint typecheck test build ## Full local CI gate (lint + typecheck + test + build)

clean: ## Remove build artifacts and caches
	rm -rf packages/*/dist apps/*/dist .turbo coverage
