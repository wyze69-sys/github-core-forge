# Security Policy

## Scope

github-core-forge is a local sandbox forge. It keeps all state in memory, binds a local port, and is not hardened for exposure to untrusted networks. Do not run it as a public-facing service.

## Reporting a vulnerability

If you find a security issue — for example a way for a request to escape the in-memory store, read host files, or crash the process for other clients — please report it privately through GitHub's private vulnerability reporting on this repository (Security tab → Report a vulnerability) rather than opening a public issue.

Include the exact request that triggers it and the response you observed. You will get an acknowledgement, and fixes will be credited in the changelog unless you prefer otherwise.
