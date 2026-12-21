# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- Standalone mode: `node main.ts` serves without a supervisor, binds `$PORT` or a kernel-chosen free port, and prints it.
- Designed profile README with banner, badges, and an honest quickstart.
- Community files: contributing guide, code of conduct, security policy, issue and pull request templates, CI.

### Changed

- Repositioned as an agent-native sandbox: a deterministic, disposable GitHub for AI agents and GitHub-shaped tooling.
- Environment variables renamed to `FORGE_ENV_URL` and `FORGE_SHOP_TOKEN`.

### Known issues

- Git protocol v2 clone/push fails with current git clients (`expected 'packfile', received 'acknowledgments'`); protocol v0 works. Fix in progress.
