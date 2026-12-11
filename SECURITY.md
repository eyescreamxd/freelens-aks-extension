# Security policy

The extension holds Microsoft Entra ID tokens and AKS admin credentials, so a vulnerability in it can
give access to clusters. Please report one privately.

## Report a vulnerability

Use **Report a vulnerability** on the Security tab of this repository (GitHub private vulnerability
reporting). Do not open a public issue or pull request for it.

Include the version, the operating system, what an attacker controls, the steps that show the
problem, and what they gain. [THREAT-MODEL.md](THREAT-MODEL.md) lists the attackers and the properties
the extension is meant to keep; it helps to name the one your report breaks.

You will get an answer within a week. Once a fix is released, the advisory is published with credit
to you, unless you ask otherwise.

## Supported versions

Only the latest release gets security fixes.

## Out of scope

These are accepted risks of the design (see `Not wanted` in [THREAT-MODEL.md](THREAT-MODEL.md)):

- attacks by a process that runs as the same operating-system user, including other Freelens
  extensions;
- a denial of service by a local party that takes the name of the helper's socket or pipe;
- the use of the Azure CLI public client ID by default.
