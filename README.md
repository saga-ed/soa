# Saga-ed/SOA

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.0+-blue.svg)](https://www.typescriptlang.org/)
[![pnpm](https://img.shields.io/badge/maintained%20with-pnpm-cc00ff.svg)](https://pnpm.io/)
[![Turborepo](https://img.shields.io/badge/built%20with-Turborepo-ef4444.svg)](https://turbo.build/)


## Quickstart

```sh
pnpm install
pnpm check
```

Full setup, build/test cheatsheet, and local-CI checks:
[docs/GETTING-STARTED.md](docs/GETTING-STARTED.md).

## Introduction

**saga-soa** is a modern, modular monorepo for building service-oriented architectures (SOA) in educational and experimental environments. It leverages [Turborepo](https://turbo.build/), [pnpm](https://pnpm.io/), and a collection of composable packages to enable scalable, introspectable, and schema-driven APIs. The project is organized into apps (`apps/web/` includes the doc site at `apps/web/docs/`) and packages (config, db, UI, etc.), supporting both serverless and traditional deployments.

Key features:

- Monorepo powered by Turborepo for fast, incremental builds
- Introspectable, schemaful APIs (type-graphql, tRPC, REST)
- Modular, logically composable microservices
- Flexible deployment: serverless or server
- Strong focus on developer experience and maintainability

## Build Out

This project is under active development. The following packages have some level of build out:

- **@saga-ed/config**: Strongly-typed configuration management using Zod schemas for runtime validation and TypeScript safety. Supports environment variable-based configuration, dependency injection (Inversify), and mock configuration for testing.
- **@saga-ed/db**: Helpers for managing connections to supported databases (MongoDB, SQL/MySQL, Redis). Designed for use with Inversify to manage shared and multiple database instances within the monorepo.
- **@saga-ed/api-core**: Express-based REST API framework with sector (controller) auto-registration, dependency injection, and schema-driven design. Provides a foundation for building modular, testable service APIs.

For more details and project tracking, see the [Project Board](https://github.com/orgs/hipponot/projects/22).

## Getting Started

[➡️ See Getting Started & Build Cheatsheet](docs/GETTING-STARTED.md)

## Architecture

![alt text](arc.png)

## Monorepo Consistency Check

Run the following command from the root to ensure the entire monorepo builds and all tests pass:

```sh
pnpm check
```

This will:

- Force a full, no-cache build of all packages and apps
- Run all unit tests in all packages and apps

**When to use:**

- Before opening a PR
- After major refactors
- Before a release
- Any time you want to verify monorepo health

## License

[MIT](LICENSE). This also covers every `@saga-ed` package version published from this repository before the change to MIT, including those whose tarball contains the GPL-3.0 text.
