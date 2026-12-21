# Security Policy

## Reporting a Vulnerability

Please do **not** report security vulnerabilities through public GitHub issues or pull requests.

Instead, report security issues privately using
[GitHub Security Advisories](https://github.com/Workday/Glimpse/security/advisories/new).

Please include:

- A clear description of the vulnerability and its potential impact.
- Steps to reproduce or a minimal proof of concept.
- Affected versions and environments (Node.js version, OS, browser).

## Trust Boundaries

See [`ARCHITECTURE.md`](./ARCHITECTURE.md) for Glimpse's documented trust boundaries, including
local dev server isolation, static playground CSP sandboxing, and path/file validation.
