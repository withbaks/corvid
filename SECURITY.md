# Security

Report vulnerabilities privately through [GitHub security advisories](https://github.com/withbaks/corvid/security/advisories/new), not public issues. Include the impact, steps to reproduce, and the version or commit.

## What corvid protects

- **Keys and tokens.** The review agent's file tools cannot read outside the checkout or inside `.git`. The verify command runs without any token or key in its environment. Pushes pass the token through git's environment config, never the command line.
- **Pushes.** `/fix-ci` and `/resolve` only push to branches in the same repository, never forks, never with force, and never to `.github/workflows/`. A push fails if the branch moved while corvid worked.
- **Triggers.** Only users with write access can run commands. Automatic CI fixes stop after one corvid commit per human push.
- **Dashboard.** The local UI listens on loopback only and refuses cross-site and non-JSON requests.
