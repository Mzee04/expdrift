# Submission draft (not submitted)

Project name: ExpDrift

Tagline: A PR guard that catches code changes silently breaking running Flagsmith experiments, and fixes them only after a human says yes.

Tracks: Track 2 (AI Agents and Feature Flags), Track 3 (Build on Open Source Flagsmith), Track 4 (Flagsmith Agent Skills). Organizer confirmed one project can enter more than one track; a participant can win only one.

Description:
Flagsmith Experimentation silently ignores events whose name doesn't exactly match the metric, and joins exposures to conversions by identity. So a tidy-up PR that renames checkout_completed to checkoutCompleted, or swaps user.id for user.email, passes every test and quietly ruins an experiment that is already running. You only find out days later when the results are flat.

ExpDrift reads the live running experiments from Flagsmith (flags, variation keys, metric events) with GET-only API calls, scans the PR's code before and after, and reports only the drift that PR introduces: renamed or missing conversion events, lost exposures, flag-name typos, identity mismatches between exposure and conversion, missing identifiers, comparisons against variation keys that don't exist, keyless variations and reserved names. Each finding names the experiment, the file and line, quotes the Flagsmith rule, and suggests a fix.

Nothing changes without a human. Fixes are GitHub suggestion blocks, or a maintainer with write access replies /expdrift apply and ExpDrift opens a separate fix PR. ExpDrift never writes to Flagsmith.

It ships as a GitHub Action, a CLI, and an Agent Skill (expdrift-fix) that walks a coding agent through the whole repair with the Flagsmith CLI: scope with git and grep, read experiments with flagsmith api and --jq, detect, propose, stop for approval, fix on a branch, draft the PR, and verify through the CLI that Flagsmith didn't change. The whole job takes about 2,220 tokens.

It runs on open-source Flagsmith: npm run selfhosted:up starts Flagsmith's official docker-compose and seeds a running experiment, so anyone can try it in one command. Tested end to end against self-hosted Flagsmith v2.295 and live on Flagsmith Cloud.

How Flagsmith is used: Management API (experiments, experiment-metrics, mv-options, exposures), Flagsmith CLI v2 in the Agent Skill, @flagsmith/nodejs with enableEvents in the demo app, self-hosted Flagsmith and Flagsmith Cloud with Experimentation enabled.

Links: GitHub repo <after push>, demo video <after recording>.
