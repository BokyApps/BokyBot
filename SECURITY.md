# Security policy

BokyBot runs an agent that executes tools on machines you own, driven by a model that reads untrusted content, so
security reports are welcome.

## Reporting a vulnerability

Please **do not open a public issue** for a security problem. Report it privately through GitHub:
<https://github.com/BokyApps/BokyBot/security/advisories/new>.

Include what an attacker can do, the version or commit, how you run it, and the smallest steps that reproduce it.
Never paste a live credential into a report.

## Supported versions

BokyBot is pre-1.0. Only the latest release and the tip of `main` receive fixes.

## Scope

In scope: the code in this repository (the Hub, the node, the web UI, the apps, the protocol and the installers).
Out of scope: someone else's deployment (only test against your own Hub and devices), third-party services, and
denial of service by volume.
