# Vertair - User Guide

**Purpose**: How the Vertair platform works and how to create a new project workspace.

---

## Overview

Vertair HQ is a cloud VM that hosts isolated Docker containers — one for each project's repository. Each container has Claude Code installed and mounts the shared agent definitions from `~/vertair/setup/`. Agents run inside these containers and interact with GitHub on your behalf. They are never given a tracker: a work item reaches an agent through its prompt, and everything an agent reports goes back through ScrumMaster to the core service.

Four shared services run alongside the project containers, and platform startup brings up all four: **Redis** (message broker), the **core service** (the datastore, Vertair's interface at `http://127.0.0.1:9100/` where you write stories and change work items, and the Django admin panel at `http://127.0.0.1:9100/django-admin/`, both behind a login with a password and an authenticator-app code), **ScrumMaster** (work router), and **Memory** (keeps every agent session's record after its container is gone). **Jenkins** (CI/CD — auto-merges to `dev` on test pass, promotes `dev` to `beta` on every merge, and ships a release once a person approves it in Vertair's work item modal) is a later addition an operator sets up separately; so are Jira, Cloudflare and the Beta VM.

Each project gets:

- Its own directory under `~/vertair/projects/`
- Its own Docker container (isolated from all others)
- Access to shared agent definitions via `/agent-docs`
- Its own git checkout at `/workspace`, which agents read
- Its own `trees` directory at `/trees`: each agent that writes code works in
  its own directory there, not in `/workspace`

---

## Prerequisites

- Vertair is running. If it is not, see "Starting Vertair" below — one
  command brings the whole platform up.
- You can reach the machine it runs on (if that is a server rather than
  your own machine, e.g. `ssh vertair-cloud`).

---

## API Tokens and Access

### Jira API Token

Atlassian Cloud API tokens have **no scope selection** — they always inherit the full permissions of the account that created them. Do not use a personal account. Instead, create a dedicated service account (see `ClaudeInstructions.md` Phase 1) and generate the token from that account. The service account's project role (Member, not Admin) is what limits access, not the token itself.

### GitHub Fine-Grained PAT

Do not use classic GitHub PATs — they are poorly scoped and can grant broad access to all your repositories. Use one **fine-grained PAT**, shared by the agents, `init-project.sh` and Jenkins. It is the same token value as `GITHUB_TOKEN` in `.env.template`, because Jenkins wires a single GitHub credential, so its permissions are the union of what each needs:

1. GitHub → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**
2. **Resource owner**: your org or personal account
3. **Repository access**: the project repository, plus every other project repository Jenkins builds, since the token is shared
4. **Permissions required**:
   - Contents: Read and Write (agents push branches; Jenkins pushes release tags)
   - Pull requests: Read and Write (agents create PRs; Jenkins merges them)
   - Commit statuses: Read and Write (Jenkins posts build results to PRs)
   - Actions: Read and Write (Jenkins triggers a desktop project's build workflow)
   - Administration: Read and Write (`init-project.sh` applies branch protection and allows auto-merge)
   - Metadata: Read (required by GitHub)

**Troubleshooting: `git push` returns 403 despite `permissions.push: true`.**
An account's collaborator/push grant and a fine-grained token's repository
allow-list are independent gates. Granting collaborator access does not add
the repository to an already-issued token's selected repositories. Check
the account's repository permission, then inspect the token actually used
by Git: its resource owner, selected repository, and Contents write permission.
Update the token's repository selection where supported; also confirm Git
and `gh` are using the intended credentials. See GitHub's
[token access and repository selection guidance](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens).

For a failing REST request, `X-Accepted-GitHub-Permissions` identifies the
endpoint's required permissions; it does **not** report the token's actual
grants or prove that its repository allow-list is correct. Compare it with
the token's settings using GitHub's
[permission reference](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens).
If the repository cannot be selected, check the documented fine-grained-token
limitations for outside/repository collaborators; another collaborator grant
alone will not resolve that limitation.

The same token is used by FE/BE agents (push branches + open PRs) and by Jenkins (auto-merge to `dev` on test pass). Jenkins is the merge authority for `dev` — agents never merge directly. Branch protection on `dev`, `beta`, and `prod` with **"Do not allow bypassing the above settings"** enforces the full flow: agents push feature branches → Jenkins merges to `dev` on green tests → Jenkins promotes `dev` to `beta` on every merge → a person creates a release in Vertair's Tasks view and chooses "Request release" in its work item modal, and Jenkins's `release-candidate` job pins the commit that Beta runs, opens the frozen `release/<sha>` → `prod` PR and deploys its preview → the person reviews the preview, decides each criterion and chooses "Approve release" → Jenkins's `production-promote` job checks the approval against the candidate, merges that PR, deploys `prod` and tags the merge commit with the approved version. A person who does not accept a release chooses "Cancel release". An agent never requests, approves or cancels a release, and no one does so in the Django admin. In a project with an external tracker, the person moves the release ticket to Done instead of approving, and no approval is recorded. A person never opens or merges the `prod` PR by hand. The approval check does not protect this token: the same token serves a project's own builds, so a project's build could merge into `prod`, or push a tag, without an approval. The job's checks make sure that Vertair's own release flow ships only what a person approved. [Release Strategy](release-strategy.md#cutting-and-promoting-a-release-batched-deliberate) states the whole flow.

---

## Starting Vertair

If Vertair is not running yet, this is how you start it — on your own
machine or on a server you have Docker on. One command does all of it.

### What you need first

- **Docker**, with the Compose plugin. `./scripts/install-docker.sh`
  installs both if you do not have them.
- **A Claude credential**, matching the `authMethod` you will set in
  `vertair.config.json`:
  - `api-key` — a Claude Console API key,
    <https://console.anthropic.com/settings/keys>, goes in `.env` as
    `ANTHROPIC_API_KEY`.
  - `oauth-token` — a long-lived OAuth token for a Claude subscription. Run
    `claude setup-token` once, complete the browser login it opens, and
    paste the token it prints into `.env` as `CLAUDE_CODE_OAUTH_TOKEN`.
- **`jq`**, the command-line JSON processor. The host scripts
  (`scripts/init-project.sh`, `scripts/init-jenkins.sh` and others) refuse
  to run, or fail partway, without it. `./scripts/install-docker.sh` does not
  install it: use your package manager (for example `sudo apt-get install jq`).
- **Disk space.** Plan for about **30 GB for a web project and 40 GB for a
  desktop project**, plus the operating system. These are estimates, not
  limits: they come from one desktop project's run (build cache 8.9 GB, images
  11.4 GB, `src-tauri/target` 4.4 GB, Jenkins workspaces 7.6 GB at their
  overnight peak, about 32 GB in all). The web figure drops the 4.4 GB target
  directory and the desktop toolchain's image layers (about 3.5 GB), about
  24 GB, and the disk sweep acts at 85% full
  (`jenkins/scripts/lib/retention-policy.js`), so each figure leaves that
  headroom. Projects of other sizes will differ.
- **An empty GitHub repository** for the project you want built, and a
  fine-grained PAT for it (see "GitHub Fine-Grained PAT" above). Vertair
  does not create the repository; it pushes into the one you made.

### The six steps

```bash
git clone https://github.com/vertair-ai/vertair.git ~/vertair
cd ~/vertair

cp vertair.config.template.json vertair.config.json   # then edit it
cp .env.template .env                                 # then edit it

docker compose up --exit-code-from vertair
```

`vertair.config.json` is five values — how Claude authenticates, what to
build, and where its code lives:

```json
{
  "schemaVersion": 2,
  "authMethod": "api-key",
  "project": {
    "name": "hello-world",
    "type": "web",
    "stack": "node-express"
  },
  "repository": {
    "url": "https://github.com/your-org/hello-world.git"
  }
}
```

`name` is lowercase letters, numbers and hyphens. `type` and `stack` come
from a fixed list of supported profiles — today that is `web` with
`node-express`, and startup tells you the current list if you get it
wrong. `repository.url` is that repository's plain HTTPS URL, with no
username or token in it — the PAT goes in `.env`, as `GH_TOKEN`.

`authMethod` is how Claude Code authenticates, and it is `api-key` or
`oauth-token`. It decides which credential `.env` must carry:
`api-key` requires `ANTHROPIC_API_KEY`, and `oauth-token` requires
`CLAUDE_CODE_OAUTH_TOKEN`, which you mint once with `claude setup-token`
and paste into `.env`. Startup refuses a `.env` missing the credential
your method requires, naming it. If `.env` carries both, Claude Code uses
`ANTHROPIC_API_KEY` first, so comment out the one you are not using.

To change the credential later, put the new value in `.env`. Then run the
install again: `docker compose up --exit-code-from vertair`. The install
updates the credential in the configured project only, the one
`vertair.config.json` names, and recreates that project's container so it
picks the new value up. It changes no other line of that project's `.env`,
so a project's own `GH_TOKEN` stays as it is. Any other project keeps the
old credential until you do two steps by hand:

1. Edit `projects/<name>/.env` and set the credential's line to the new
   value.
2. Run `docker compose up -d` in `projects/<name>`.

`.env` is where you put every secret. Startup copies the ones a service needs
into that service's own `.env` (and the project's), each written
owner-readable only; nothing else holds a copy.
The first section of `.env.template` is what startup needs: your Anthropic
key, the project's `GH_TOKEN`, the Django admin account you will log in
with (a password, then an authenticator-app code), and two PostgreSQL passwords and two Django secret keys you invent —
one of each for the core service, one of each for Memory
(`openssl rand -hex 24` four times). Everything below that first section
belongs to Jira, Cloudflare, Jenkins and the Beta VM, which you add later
if you want them — leave them blank.

### What happens then

`docker compose up --exit-code-from vertair` builds and starts one
container, and streams what it is doing. That container brings up the rest
— Redis, the core service, ScrumMaster, Memory, and your project's own
container — and then exits, and the command exits with the same status.
Status 0 means Vertair is up. Nothing to run in between. (The
`--exit-code-from` flag is what carries the container's status out to your
shell; plain `docker compose up` would return 0 even after a failed run.)

A first run builds five images and takes a while. Run it in the
foreground and watch; if you would rather watch from elsewhere,
`.vertair/status.json` in the checkout says which step is in progress and
how each service is doing, and `.vertair/startup.log` holds the same
step-by-step lines, tailed live into your terminal. `.vertair/agent.log`
holds everything the platform itself printed while working through those
steps.

If something goes wrong, the run stops with a nonzero status and says what
failed. Fix it and run the same command again — re-running is safe, and
picks up where it left off rather than starting a second copy of anything.

All three files stay in the checkout after the run ends, whether it
succeeded or failed, and nothing deletes them. `.vertair/startup.log` is
not the whole of what scrolled past in your terminal, though: it holds
each step's own progress lines, not the two lines printed before that
tail starts, and not the platform's own setup output while it works
through those steps — that goes to `.vertair/agent.log`, which is the
file to read when a run stops partway and you want to know what it was
doing. It can quote whatever the setup was looking at, so it is readable
only by you. A run that ends without finishing also copies that file's
last 40 lines into `.vertair/startup.log`, under the line saying it did
not complete, so one file answers the first question. Running again moves
the previous run's log, status record and `agent.log` to
`.vertair/previous/` rather than overwriting them, so you still have the
failed run to look at.

### Writing your first story

Open <http://127.0.0.1:9100/>, Vertair's interface. Without a session it shows one link, to Core's login page at `/accounts/login/`. Log in with the `VERTAIR_ADMIN_USER` and `VERTAIR_ADMIN_PASSWORD` you put in `.env`.

Every person needs a second factor, so the first login leads to enrolment: Core asks you to confirm your password once more, then shows a secret and a QR code. Add the secret to an authenticator app on your phone, type the six-digit code the app shows, and save the recovery codes Core then displays. Each recovery code works once. From then on a login takes the password and a current code, and until you have enrolled the interface stays closed to you. "Accounts" below covers further people and what to do when you are locked out.

Open the **Tasks** view and click **New work item**, beside **New release**. The form **New work item** opens. Fill in these fields:

| Field | What you choose or write |
|---|---|
| **Project** | Your project. It is chosen already when the **Tasks** view named it, or when Vertair has only one project. |
| **Type** | `story`. |
| **Feature** | The feature the story builds, or **No feature**. See [Following features](#following-features). |
| **Name** | The story's name, on one line. |
| **Behavior**, **Acceptance Criteria**, **Constraints**, **Edge Cases**, **Out of Scope** | The five story fields. Each must hold text. Write `None` in a field that does not apply. |
| **Agent** | `refinement-agent`. |
| **Status** | `ready`. |

Leave the other fields as they are: **Description**, **Person**, **Priority**, **Files it will change** and **Services it will change**.

The **Feature** field shows only when the type is `story`:

- A *feature* is one capability of the project. Most features have a Feature Specification, a document in the library that describes the capability.
- The first choice is **No feature**. Then come the project's features that have a specification, grouped under the title of the PRD that governs them. Features that no listed PRD governs come last, under **No PRD**.
- A replaced feature is not offered. A change of project clears the field.
- If the features cannot be read, the form says "The features could not be loaded, so only "No feature" is offered."
- The story's feature decides where the story counts in the **Features** view. See [Following features](#following-features).

**Save** stays disabled while the name or a story field is blank, and the form lists those fields after "Still blank:". With `refinement-agent` and `ready` chosen, the form says "Saving this starts the agent refinement-agent, or queues it when other work holds the item." Click **Save** once. The story is saved with its fields, its agent and its status together.

If Core refuses the save, the form shows Core's reason and keeps every field. If no answer arrives, the form says so; click **Save** again, because the same request is sent and it does not create a second item.

After the save, the interface opens your project's **Tasks** view with the new story in its modal.

That is the whole loop. The story is routed to the Refinement Agent, which breaks it into subtasks for the agents your project has; each of those runs in your project's container and opens a pull request on the repository you named.

Nothing else is yours to do, and the **Tasks** view is where you watch it happen. The story appears there, and its status changes by itself. Reload the view and the story's status has moved from `ready` to `in-progress`: that is an agent having picked it up. Every work item does this, the subtasks the Refinement Agent creates included, so the view tells you at a glance which pieces are being worked on right now. A work item still sitting at `ready` has not been picked up; open it and read its comments, which is where anything that refused to run says why.

A comment that starts with "Held, not dispatched yet" means that the work item waits for other work: a work item that blocks it, a repair of the project's failed integration build, or work in progress on the same files. You need not do anything, because Vertair starts a held work item by itself once nothing holds it. The page `/django-admin/workitems/workitem/admission/` lists the work in flight and the work held for the project you choose, with the reasons.

A comment that starts with "The session failed" gives the cause of a failed agent session. When it also says "This is its one new attempt", you need not do anything: Vertair starts a new session for the work item by itself, and the item stays in progress meanwhile.

### Filing a bug or an improvement

The form **New work item** also files a bug or an improvement. Choose `bug` or `improvement` under **Type**; the form offers `story`, `task`, `bug` and `improvement`, in this order. A bug is code that does not work as intended. An improvement changes something that works as intended but is poorly designed, or costs too much to keep.

- Neither has story fields. Under **Description (the agent reads its instructions here)**, write for a bug what goes wrong and how to see it, and for an improvement what should change and why.
- **Name** is the only field that must hold text.
- Leave **Agent** at **Nobody** and **Status** at `proposed`, and saving dispatches nothing: the item waits in the **Tasks** view until a person moves it. The form shows no sentence about an agent.
- Choose an agent and `ready` only when an agent should start on the item at once. The form then says "Saving this starts the agent `<agent>`, or queues it when other work holds the item."
- Vertair gives a bug or an improvement no number of its own. Its id and its name identify it.

The rest works as for a story: a refusal keeps every field, a lost answer can be saved again without creating a second item, and an accepted save opens the item in its project's **Tasks** view.

### Changing your mind later

The configuration is recorded the first time it succeeds, in
`.vertair/config-identity.json`. Changing `project.name` or
`repository.url` afterwards and re-running is refused, with nothing
touched — otherwise you would quietly get a second project rather than a
renamed one. To build something else, start from a fresh checkout.

### Upgrading

Back up first. An upgrade changes both databases, and only a backup brings
back data that is lost. These commands write Core's database, its stored
files with the library, Memory's database and its session archive to the
folder you run them in. Keep that folder outside the checkout:

```bash
docker exec core-postgres sh -c 'exec pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB"' > core.dump
docker exec core-api tar -C /var/lib/vertair/artifacts -cf - . > artifacts.tar
docker exec memory-postgres sh -c 'exec pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB"' > memory.dump
docker exec memory-api tar -C /var/lib/vertair/memory/archive -cf - . > memory-archive.tar
```

Then pull a later version and run `docker compose up --exit-code-from
vertair` again.

One upgrade takes one more step. The version that stores each Feature
Specification's PRD needs this command run once, after the upgrade
finishes:

```bash
docker exec core-api python manage.py fill_governing_prds
```

It fills in the PRD of each specification where the PRD can be
determined. It lists the specifications that still need a PRD, with the
reason for each, so that a person can set it. It never replaces a PRD
that is already set, so running it again is safe.

To go back from that version to the one before it, undo one change to
Memory's database first, while the new version is still checked out:

```bash
docker stop memory-indexer pm-agents
docker exec memory-api python manage.py migrate index 0004
```

Then check out the earlier version and run `docker compose up
--exit-code-from vertair`. Without the `migrate`, the earlier
`memory-indexer` cannot write to the index, and it removes each changed
document from it. Core's database needs no such step: the earlier version
runs with the added column. It cannot delete a PRD that a Feature
Specification still names, or change the type of a specification that names
one.

### Upgrading an install that already has projects

Agents that write code now work in their own directory under `/trees`,
which each project's container mounts from `projects/<name>/trees`. A
project created before this change has no such mount, and a coding task
there fails with `working_tree_failed`. For each existing project:

1. Run `./scripts/init-project.sh` again for the project, from the root of
   the Vertair checkout, with exactly this command:

   ```bash
   printf '<name>\n\ny\n' | ./scripts/init-project.sh --deployment other
   ```

   The three lines are the script's three answers: the project's name, an
   empty repository URL, and `y` to confirm. The script creates
   `projects/<name>/trees` and adds the one line `- ./trees:/trees` to the
   project's `docker-compose.yml`, after the `./src:/workspace` mount, and
   changes nothing else in that file.

   The answers matter:

   - **The type is `other`, not `web`.** The type `web` copies the web
     template over the project's own files in `src`. `other` copies
     nothing. It prints that no boilerplate is defined for the target, and
     that is expected here.
   - **The repository URL is empty.** A repository URL makes the script
     commit everything in `src`, push it and set branch protection.

   The script's closing text also names a build, a remote and a push. They
   are for a new project and do not apply here. Do not run them. Then check
   that the project's own files are as they were: `git -C
   projects/<name>/src status --short` prints what it printed before you
   ran the script.
2. Recreate the project's container so it gets the new mount:
   `cd projects/<name> && docker compose up -d --force-recreate`.
3. Look for uncommitted work in `projects/<name>/src`, with `git -C
   projects/<name>/src status`. Agents no longer work there, so anything
   left uncommitted from before the upgrade is not picked up by them. Commit
   it or move it on yourself.

### Upgrading to story checks and the verifier's engine

This release adds the story check, the verifier's container engine and the
verifier's user. Upgrade Core, ScrumMaster, the runtime and the project
images first. Then, while no session runs, for each existing project:

1. Run `init-project.sh` with a configuration file and no terminal input:

   ```bash
   ./scripts/init-project.sh --config <file> < /dev/null
   ```

   The file holds the project's `name`, `type` and `stack`, the same values
   it was created with, and **no `repository`**. With a repository and a
   token, setup commits, pushes and rewrites the branch protection.

   The type `web` copies the web template into `projects/<name>/src` again,
   over files of the same name. Afterwards, check that the project's own
   files are as they were with `git -C projects/<name>/src status --short`,
   and restore what the script changed.
2. Add the lines that it prints to the project's `Dockerfile`: the user
   `verifier`, and anything else it says is missing.
3. In the project's folder, run `docker compose up -d --build`. This
   rebuilds the containers with the verifier's user, which must exist before
   ScrumMaster restarts and can start a verifier.
4. Restart ScrumMaster, and Core's `api` and `consumers`. They read the
   project list only when they start.

Once for the installation, after every part runs the new version, run
`python manage.py evaluate_story_checks` in Core. It starts the checks of
stories whose work was already delivered.

### The verifier's engine and user, and their limits

**The container engine.** Setup adds to each project a container engine
that a verifier uses to start containers. It needs:

- A 6 GB disk file for each project, in `projects/<name>/engine-disk`.
  Setup adds the engine only when 7 GB are free. An archive of the project
  can leave this folder out.
- One loop device for each project. A host has about eight unless the loop
  module's `max_loop` option is raised.
- Free host user and group numbers 300000 to 365536, in `/etc/passwd`,
  `/etc/group`, `/etc/subuid` and `/etc/subgid`.
- After each restart of the host, `docker compose up -d` in each project.

`ENGINE_BLOCK_ALSO` in the project's compose file adds networks that the
engine must not reach. If the host has a public address, name it there.
When the host cannot carry the engine, setup leaves it out with a warning
that says why, and a verifier then reports what needs a running image as
`unverifiable`.

**The verifier's user.** A verifier runs as the user `verifier`, and cannot
read a writer's environment. A project image built before this release ends
each verification with `verifier_user_unavailable` until it is rebuilt with
the lines from step 2 above. Limits:

- Files that a verifier leaves in `/tmp` stay there.
- All verifiers of a project share one user.

### Upgrading to the Features view

This release adds the **Features** view; see [Following features](#following-features). It needs no change of a database table. Two settings and one command come with it.

**The two settings.** Both are optional. Without them, the mark **Shipped in** does not say whether this install runs the version.

| Setting | Where | What it holds |
|---|---|---|
| `VERTAIR_RELEASES_PROJECT` | The `.env` of the Vertair checkout | The name of the project whose releases this install runs, as Vertair shows it. It is empty by default. Core compares versions for that project only. |
| `VERTAIR_RELEASE` | Written by Vertair itself | This install's version: the newest version tag, such as `v1.4.0`, that the running checkout contains. Each start writes it into Core's settings. It is empty when the checkout has no such tag, and the start goes on. Do not set it yourself. |

After you set `VERTAIR_RELEASES_PROJECT`, run `docker compose up --exit-code-from vertair` again, so that Core reads it.

**The fill.** Stories that were written before this release have no feature, so their features show no stories. The fill gives them their features. Run it once for each project, after the upgrade finishes. Run it first without `--apply`: that *dry run* writes nothing and prints what it would do. Read its report. Then run it with `--apply`, which writes and prints the same lines:

```bash
docker exec -i core-api python manage.py fill_features --project <name> --evidence - < evidence.json
docker exec -i core-api python manage.py fill_features --project <name> --evidence - --apply < evidence.json
```

`<name>` is the project's name. `--evidence -` reads the evidence list, described below, from the file `evidence.json` in the folder you run the command in. Leave out `--evidence -` and `< evidence.json` when you have no list.

The fill looks at each story of the project that is not deleted and has no feature, and the first rule that applies decides its feature:

1. A general link of the story names a Feature Specification. The fill takes the first link, and the report names the others.
2. The story's description or story fields name exactly one specification, by its path from `features/` on, or by its whole title as separate words, in the same letter case.
3. A Build Brief that the story links names exactly one specification in its text.
4. None of these. The story gets no feature, and the report gives the reason.

A story that is assigned to `quality-engineer-agent` is a check of another story. It is reported, and it gets no feature, unless rule 1 applies. The fill never changes a feature that a story has. It changes no status, creates no work item and starts no agent.

The fill offers each project only its own specifications: those that belong to the project, as the open document shows them (see [The projects of a document](#the-projects-of-a-document)). It does not link a replaced specification or a specification of another project. For such a specification the report gives Core's reason, which names both projects: "The story belongs to the project `<project>`, and the specification `<id>` belongs to the project `<other>`." When the project of the specification is missing, the reason says so and names the projects of its PRD. Choose the specification's project on its document, and run the fill again.

**The evidence list.** A feature that shipped before its stories were linked has no stories and no status, so it stands in no group. The evidence list proves that such a feature shipped, and the fill then sets its specification to Delivered. The list is JSON, with one entry for each proof:

```json
[
  {
    "feature": "prds/search/features/search-by-number.md",
    "record": "prds/search/RELEASE_NOTES.md",
    "line": "- Search finds a decision by its number (search-by-number.md)."
  }
]
```

| Entry | What it means |
|---|---|
| `feature` | The path of the Feature Specification, from the root of the library repository that the project is connected to. |
| `record` | The path of the record that shows the feature shipped, from the root of the same repository. Its file name must match `RELEASE_NOTES*.md`, `*DOC_VS_CODE_AUDIT*.md` or `BUILD_AUDIT*.md`, and it must be on `main`. |
| `line` | One whole line of the record, copied exactly. Spaces at its two ends do not matter. The line must name the feature by its path from `features/` on, by its whole title, or by its whole file name. |

A list that is not of this form ends the command before it writes anything. A path or a title that two specifications share names neither of them.

The fill sets Delivered only for a specification that has no status, is not replaced and has no counted story after the links of this run. It does not change the document's text. The report lists every other specification without a status, with its reason. Where no entry names one, the report names the records that mention it, so that you can read them and add an entry.

The report starts with `linked <number>` and one line for each story, and goes on with `delivered <number>` and one line for each specification. A dry run ends with "dry run: nothing was written; run again with --apply to write". A second run with `--apply` changes nothing.

**The document statuses.** The list **By status** of the **Documents** view groups the specifications by their status; see [Documents by status](#documents-by-status). It adds no table and no column, so the database needs no migration. A specification that was written before the list often has an empty status, and it then stands in **No status**. A second fill, `fill_document_status`, gives it the status that its header names. Do step 1 for each project. Do steps 2 to 4 once, with the name of any project, because one run covers the whole library:

1. Run `fill_features` for the project, first without and then with `--apply`, as above.
2. Run `fill_document_status` without `--apply`, and read the list:

   ```bash
   docker exec core-api python manage.py fill_document_status --project <name>
   ```

3. Look in that list for features that are finished but would get a status other than Delivered. Give the feature fill evidence for them in `evidence.json`, and repeat steps 1 and 2.
4. Run `fill_document_status` with `--apply`:

   ```bash
   docker exec core-api python manage.py fill_document_status --project <name> --apply
   ```

Run step 4 only when the install has **Start this build**. In an older release, the start of a feature would offer features that are not ready.

The first line of each run says that `fill_features` runs first. The reason is that the feature fill sets Delivered only on an empty status. Then the command prints one line for each specification of the library whose status is empty, in the order of the paths. A specification is a Major-version PRD or a Feature Specification. Each line has the path and either the status that it gets or the reason why it stays empty. The first row that applies decides:

| The specification | Its line |
|---|---|
| Another document replaces it | stays empty: `It was replaced.` |
| Its path is not under `strategy/prds/` | stays empty: `It is not under strategy/prds/.` |
| One of its stories has started: its status is anything but `proposed` or `cancelled` | stays empty: `It has a story that has started.` |
| Its file cannot be read from `main` | stays empty: `It cannot be read from main.` |
| Its header names no status | stays empty: `Its header has no status.` |
| Its header names two different statuses | stays empty: `Its header has more than one status.` |
| Its header says WIP | gets WIP |
| Its header says Draft | gets Draft |
| Its header says Approved | gets Ready for Audit |
| Its header says Locked | gets Audited |
| Its header says another word | stays empty: `Its header says "<word>".` |

The command reads the first word of each status in the header. Capital letters, marks for bold text or code, and punctuation at the end of the word do not matter.

The last lines give the number for Draft, WIP, Ready for Audit and Audited, then `stays empty: <number>` and `already has a status: <number>`. A dry run writes nothing, to the database or to git, and ends with "dry run: nothing was written; run again with --apply to write". With `--apply`, each line says what was written, such as "set to WIP". The fill never replaces a status, so a second run writes nothing.

`fill_document_status` reads the library that the project is connected to, and every specification in it. Every project of an install uses the same library, so one run for one project covers the specifications of all of them. A name that is not a project ends the command with the error "`'<name>' is not a project with a library repository; nothing was written`".

### Upgrading to decision and approval types

This release gives each decision the type `decision`, and it adds approvals; see [Approving a document](#approving-a-document). Its migration gives the type to the decisions that exist. Then run this command once, after the new release is up:

```bash
docker exec core-api python manage.py type_decisions
```

It gives the type to a decision that the earlier release completed while the upgrade ran. It prints the number of items that it changed, and normally prints 0. A second run changes nothing.

**The way back.** Core's database needs no step. The earlier release runs with the new table. It finds a decision by its link, so the **Decisions** list, the card and the answers keep working. These limits hold:

- A decision that the earlier release creates has the type `task`. After the next upgrade, run `type_decisions` again, and it gets its type.
- The earlier release does not know the approval's card or its guard. An open approval looks like a task there, and a person can close it with a status change. The new release then says "This item was closed without an answer. Nothing was approved." An answered approval keeps its record.
- The earlier release rejects a request for an approval that waits in the queue, and creates nothing. The agent asks again after the next upgrade.
- Do not connect a project to the external tracker while the earlier release runs. Its command would send a decision with the issue type "Decision".

### Upgrading to the table of moves

This release gives Core one table of every move that a work item can make, and Core refuses any other move; see [A refused move](#a-refused-move). The table itself adds no column and changes no row. Before you install it, compare the table with the moves that your installation has made. A move that your work needs and the table lacks would be refused after the upgrade. Take these steps once, in this order:

1. Change each script of yours that moves items inside Core for a person, so that it gives the origin `external-api`. The earlier version already accepts that origin. Without it, Core takes the move for one of Vertair's own, and the new version refuses a move that only a person can make.
2. Back up, as [Upgrading](#upgrading) says. Leave the earlier version running.
3. Check out the new version, and build Core's image without starting it. In `services/core`, run `docker compose build migrate`.
4. In `services/core`, run the comparison from the new image on the database of the earlier version:

   ```bash
   docker compose run --rm --no-deps migrate python manage.py compare_moves --project <name> --person <actor>
   ```

   It is a one-time command, in the form of the service `migrate`: it starts a container from the new image, runs the command in place of `migrate`, and removes the container. `--no-deps` leaves the running database as it is. The command only reads, and it reads only columns that the earlier version has.

   - `--project <name>` compares only the moves of that project's items. Without it, every project counts.
   - `--person <actor>` counts the moves of that actor as a person's, whatever the record says. Give it for a script or an account that moved items for a person. You can give it more than once.
5. Read the lines. When `Without a row` is 0, install the new version, as [Upgrading](#upgrading) says: run `docker compose up --exit-code-from vertair` in the root of the checkout.
6. On the first days, read Core's log for lines with `move refused`. Each names a move that the table does not allow.

Each line is one group of moves with the same kind of item, the same two statuses, the same maker and the same actor, the largest group first:

```text
<count>  <kind>  <old> -> <new>  <maker>  <actor>  <newest date>  <rows>
```

For example:

```text
2  task  ready -> in-progress  vertair  backend-agent  2026-12-01T10:08:00+00:00  work-started, work-started-again
1  task  in-review -> qa  vertair  backend-agent  2026-12-01T10:07:00+00:00  same standard status
1  task  ready -> assigned  vertair  dispatcher  2026-12-01T10:02:00+00:00  no row
1  task  ready -> proposed  unknown  operator-script  2026-12-01T10:06:00+00:00  person: hand-task; outside-tool: outside-tool
Moves: 5
Without a row: 1
Maker unknown: 1
```

- The kind is `story`, `part`, `task`, `release`, `decision` or `approval`, by the item's present type and its parent's. The statuses stand as they are stored.
- The maker is `person`, `vertair` or `outside-tool`, from the origin that Core recorded for the move. It is `unknown` when no origin was recorded.
- `<rows>` names the moves of the table that fit. `no row` means that none fits, so the new version would refuse such a move. For an `unknown` maker, it names each maker that has a fitting move, with its moves. `same standard status` means that the two statuses stand for the same standard status, and such a move needs no row.
- The last three lines count the moves, the moves without a row, and the moves with an unknown maker.

The command ends normally also when moves have no row.

**A line without a row.** Report each line that says `no row` before you install the new version, with the whole line. Do not install it until the report is answered: after the upgrade, Core refuses that move. A line with an `unknown` maker and a person among its makers can be a script that worked for a person; run the command again with `--person <actor>` for it.

**The way back.** Core's database needs no step. The release adds columns and tables for the projects and the facts of documents and for the address of a release's test run, and the earlier version ignores them. Check out the earlier version and run `docker compose up --exit-code-from vertair`. The earlier version refuses no move by the table. An item keeps the status that it had when you went back.

### Upgrading to decision status

This release lets an answer send a decision back to its asker; see [Answering decisions](#answering-decisions). Its migration adds one empty column and changes no row. Take these steps in this order:

1. Install Core, ScrumMaster, the agents' tools and the instructions together.
2. Run `docker exec core-api python manage.py send_back_answered_decisions` and read the list.
3. Run it again with `--apply` and the ids whose answer settled nothing, such as `docker exec core-api python manage.py send_back_answered_decisions --apply <decision id> <decision id>`. Leave out a decision whose record could not be written; its assignee can press **Mark done**.
4. Run steps 2 and 3 once more when the record tasks that started before the upgrade have ended.
5. Merge the change in the Management repository that sends the marks of the options that settle nothing.

Without `--apply` the command writes nothing. Each line holds the id, the question and the answer of an open decision that has an answer, no own answer and no record, that no later decision puts again, that did not go back, and whose record tasks have all ended as `done`. A decision whose record task still runs is not listed.

With `--apply`, each named decision that is on the list goes back to the asker, and its id is printed. The command refuses an id that is not on the list: it prints the id with the reason, changes nothing for it, and ends with an error. A decision that went back is not listed again, so a second run lists only what is left.

A decision that was put again before the upgrade stays as it is. It shows **Re-presented**, both decisions hold the work, and its assignee closes it with **Mark done**.

**The way back.** Take back the merge in the Management repository first, because the earlier release refuses the marks of options that settle nothing. The earlier release ignores the new column. It shows a decision that went back as open and answered, and its assignee can close it. Moved links and cancelled decisions stay as they are.

### Upgrading to the chat on every page

This release puts the chat on every page; see [Chatting about a page](#chatting-about-a-page). The upgrade ends the chats that are live. Their text is not kept, so finish them first.

Start the new release as a whole. Core and PM Agents come from the same release, because Core sends each message with the page and with the access that lets the agent read.

**The way back.** Start the earlier release as a whole. The chats that are live end again. Nothing else of the chat is kept, so there is nothing to take back.

---

## Running Vertair behind a reverse proxy

Out of the box Core answers only on this host's loopback, at
`http://127.0.0.1:9100`, and a person on the host logs in there over plain
HTTP. To let people reach Vertair from other machines, put it behind a
reverse proxy you already run. Vertair ships no proxy and this guide does
not explain how to install or configure one, a tunnel, a VPN or a firewall.

### What Core expects from the proxy

Core assumes the proxy does these four things:

- It terminates TLS and forwards every request to Core's published port over plain HTTP.
- It passes the browser's `Host` header unchanged.
- It sets `X-Forwarded-Proto` to `https`.
- It sets `X-Forwarded-For` so that the last entry is the client's address.

### The three settings

Put these in the platform `.env` (`.env.template` describes each). Startup
copies each one that is set into `services/core/.env`, and stops before any
container starts, naming the setting, when a value is unusable.

| Setting | Example value | What it does |
|---|---|---|
| `CORE_PUBLIC_ORIGINS` | `https://vertair.example.com` | The HTTPS origins people use, comma-separated. Core trusts each one for posted forms and accepts its host name. Once it is set, the session and CSRF cookies are `Secure`, so logging in over plain HTTP on loopback no longer works on this install. |
| `CORE_TRUSTED_PROXIES` | `192.0.2.10` or `192.0.2.0/28` | The proxies' addresses or CIDR ranges, comma-separated. The word `host` means a proxy on this same host. Core believes `X-Forwarded-For` and `X-Forwarded-Proto` only from these. |
| `CORE_PUBLISH_ADDRESS` | `192.0.2.20` | One address of this host on which to publish Core's port 9100, in addition to loopback. Not a loopback address, and not `0.0.0.0` or `::`. |

Startup refuses these faults:

- a public origin that is not `https://` followed by a host and an optional port;
- `CORE_PUBLIC_ORIGINS` set while `CORE_TRUSTED_PROXIES` is empty, because every person would then share one login limit;
- a trusted proxy that is neither an address, a range nor `host` (an IPv4-mapped entry such as `::ffff:192.0.2.10` is read as its IPv4 address, and an IPv4-mapped range shorter than `/96` is refused);
- `CORE_PUBLISH_ADDRESS` set to something that is not an IP address, or to a loopback or all-interfaces address.

Core answers 400 for any host name other than `localhost`, `127.0.0.1`,
`[::1]`, `core`, `core-api` and the host of each public origin. The
published port serves only the UI's page at `/`, the login, the admin, the
library API, static files, `/health` and a person's assertion calls. Every
other path answers 404 there; the machine routes that services and agents
call are on Core's internal port, `core:9100` inside the Docker network,
which is never published.

The `CORE_PUBLISH_ADDRESS` mapping is added by platform startup. If you run
`docker compose up` by hand in `services/core`, you get only the loopback
mapping.

### Which value of `CORE_TRUSTED_PROXIES`

When the proxy's own address reaches Core unchanged, list that address (or
its range). Docker can instead present a connection that arrives through a
published port as coming from the Docker network's gateway, so that the
proxy does not match its entry. Every person would then share one login
limit. If that happens, list `host`.

Listing `host` trusts every client that reaches the published port, so this remedy is safe only when the proxy is the only client that can reach it.

Which of the two applies on your network has not been measured: the check,
from another machine and from the host itself, comes with the live campaign
of a later release (v9.3). Until then, start with the proxy's address and
change to `host` if every person shares one login limit.

### Keep the network between the proxy and Core private

Passwords, authenticator codes and session cookies reach Core over plain
HTTP. The network between the proxy and Core therefore has to be private,
and only the proxy should be able to reach the published port. Core limits
failed logins to 5 per client address in 300 seconds, but a client that
keeps failing from one address is stopped only by keeping it off the
published port.

### Accounts

**Create a user.** Log in to the admin as an administrator and open
**Authentication and Authorization → Users → Add user**. Set a username and
a password, then on the next page tick **Staff status** to let that person
into the admin and grant the permissions they need. Core has no signup,
email or password-reset page: an operator creates users and resets
passwords.

**Let a person accept stories.** Only an active member of the group
`assignable-users` can accept a finished story or send it back. The
account that startup creates is not in the group, and an administrator
needs the group too. To add an account, open it under **Authentication and
Authorization → Users** in the admin, and add `assignable-users` under
**Groups**. A person who is not an administrator also needs the permission
**Artifacts | artifact | Can change artifact** (`artifacts.change_artifact`)
under **User permissions**. That is the only permission the check asks
for. Keep every account that an agent session uses out of the group.

**Enrol.** A new person's first login leads to enrolment, as described under
"Writing your first story". The password alone leaves the admin closed.

**Regain access from the host.** An operator with root on Core's host can
always recover an administrator's access without the login page, the
second factor or the login limit. Run each command in the `core-api`
container:

```bash
# Set a new password (asks for it at the terminal)
docker exec -it core-api python manage.py changepassword <username>

# Create another administrator
docker exec -it core-api python manage.py createsuperuser

# The person lost their phone: remove their authenticator and recovery
# codes and end their sessions; they enrol again at their next login
docker exec core-api python manage.py clear_second_factor <username>

# A client address is at the login limit: clear its count so it can log in at once
docker exec core-api python manage.py clear_login_limit <address>
```

`clear_second_factor` exits non-zero for an unknown username, and
`clear_login_limit` exits non-zero for a value that is not an IP address.
Without `clear_login_limit`, the limit clears by itself after five minutes.

---

## Creating a New Project

*Platform startup already creates the project your `vertair.config.json`
names — you do not need this section for that one. This is how to add
another project by hand to a Vertair that is already running.*

### Before you run the script

Two things must exist before `init-project.sh` can finish:

1. **Memory's shared harness volume**, `vertair-harness` — platform startup creates it; by hand, see `docs/ClaudeInstructions.md` "2.6 Memory". The script checks for it before asking anything and refuses, naming Memory, without it.
2. **GitHub repository** — create it on GitHub first (empty is fine). The script will prompt for its HTTPS URL, your `GH_TOKEN` (fine-grained PAT — entered securely, not echoed to the terminal), and will push the initial commit automatically. No deploy key setup required.

> **A repository that already has commits must be cloned first**
>
> The script never fetches from GitHub. If `projects/<project-name>/src/.git` does not exist, it runs `git init` there, makes a fresh initial commit and pushes it. That commit shares no history with your repository, so GitHub rejects the push as non-fast-forward and the script stops with `could not push '<branch>'`.
>
> To keep the existing history, clone the repository into place before running the script:
>
> ```bash
> mkdir -p ~/vertair/projects/<project-name>
> git clone https://github.com/org/repo.git ~/vertair/projects/<project-name>/src
> ```
>
> Then check out the branch you want pushed, since the script pushes whichever branch `src/` has checked out and refuses a detached HEAD. Run the script with the same project name and the same URL. It then reports `Git repository already exists — skipping init.` and keeps your history.

### The fast path: ask Claude

The easiest way to create a new project is to ask Claude Code to do it. Claude will run `scripts/init-project.sh` on your behalf and prompt you through the steps:

> "Set up a new Vertair project called hello-world"

Claude will:

1. Prompt for the project name, Jira key, and GitHub HTTPS URL
2. Create `projects/hello-world/` with a `docker-compose.yml`, `.env` stub, and initialised git repo
3. Create the Jira project and apply all custom fields to its screens

### The manual path: run the script directly

```bash
ssh vertair-cloud
cd ~/vertair
./scripts/init-project.sh
```

The script will prompt for:

- **Project name** — lowercase letters, numbers, and hyphens (e.g. `hello-world`)
- **Jira project key** — suggested automatically, or enter your own (e.g. `HW`)
- **GitHub HTTPS URL** — e.g. `https://github.com/org/repo.git` (leave blank to skip)
- **GH_TOKEN** — fine-grained PAT (entered securely, written to `.env`; leave blank if skipping GitHub)

It creates:

- `projects/hello-world/docker-compose.yml` — pre-configured with the `vertair` network, env file, the `./src:/workspace` and `./trees:/trees` mounts, agent-docs mount (the runtime reads the module manifests under `/agent-docs/modules` to resolve its roles), and the harness mount (the project's subdirectory of Memory's shared `vertair-harness` volume at `/home/vertair/.claude/projects`, so agent sessions survive a recreate); container startup runs `gh auth setup-git` using `GH_TOKEN`
- `projects/hello-world/.env` — with `PROJECT_NAME`, `REDIS_HOST`, the Claude credential for the platform's `authMethod` (`ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`), `GITHUB_URL`, and `GH_TOKEN`
- `projects/hello-world/trees/` — where each agent that writes code gets its own directory, owned by the owner of `src`
- `projects/hello-world/src/CLAUDE.md` — project notes stub; fill in before the first agent run
- The Jira project (company-managed Kanban) with all custom fields applied to every screen

---

## After init-project.sh

> **Manual step required — configure board columns**
>
> `init-project.sh` applies the Vertair Kanban workflow (`Backlog → Shovel Ready → In Progress → In Review → Done`, plus an `Abandoned` status in the Done category, reachable from every status) to your Jira project, but Jira's board column configuration cannot be updated via API. Without this step your board will show the wrong columns and statuses will appear unmapped.
>
> Go to your board → **Board Settings → Columns** and:
>
> - **Add** columns for **Shovel Ready** and **In Review**
> - **Add** a column for **Abandoned**, in the Done category's column or its own, so abandoned tickets are not left unmapped
> - **Remove** the default **Selected for Development** column
>
> This is a one-time step per project and takes about two minutes.

### Step 1: Add a Dockerfile

Choose the appropriate template for your tech stack:

```bash
cd ~/vertair/projects/<project-name>
cp ~/vertair/Docker\ Templates/Dockerfile-node.template ./Dockerfile
# or
cp ~/vertair/Docker\ Templates/Dockerfile-python.template ./Dockerfile
```

Customize as needed for your project's dependencies.

### Step 2: Build and start the container

```bash
docker compose build
docker compose up -d
docker ps  # verify it's running
```

### Step 3: Verify Claude Code

```bash
docker compose exec dev claude --version
docker compose exec dev ls /agent-docs  # should show binding/, commons/, modules/ and the platform files (runtime/, SCRUMMASTER_SPEC_v1.md, ...)
```

### Step 4: Start the agent runtime

The runtime listens for work from ScrumMaster and invokes Claude Code for each task. Use PM2 so it restarts reliably after crashes or dependency changes:

```bash
docker compose exec dev pm2 start tini --name subscriber --interpreter none -- -s -- node /agent-docs/runtime/main.ts
```

For quick debugging you can also run it directly:

```bash
docker compose exec dev tini -s -- node /agent-docs/runtime/main.ts &
```

---

## Import an existing folder of documents

Core's library can take in a folder of documents you already have, such as a `strategy/` folder.
The import commits the files to the library and registers each one.

The files go into a library repository. One library repository serves every project of the install.
The first import creates it. Without `--repo`, its name is `library`.
A later import names the present repository with `--repo`, and the files go into it.

The command refuses to create a second library repository.
When the install has one already and `--repo` names another, it ends with "the install already has the library repository `<name>`, and one library serves every project; import into it with --repo `<name>`".
It makes this check before it creates anything, so nothing is written.
An import into a repository that exists works as before, also on an install with two library repositories (see [An install with two library repositories](#an-install-with-two-library-repositories)).

When no registered project has the repository's name, the command prints a line before it writes anything, and imports anyway.
The line says that documents without a stored project will belong to no registered project, and that a PRD can be given its project on the open document; see [The projects of a document](#the-projects-of-a-document).

Run this in `services/core`:

```bash
cd ~/vertair/services/core
docker compose run --rm -v <absolute path>:/import:ro api python manage.py library_import --from /import --folder <folder>/ --repo <repository>
```

- `<absolute path>` is the folder on the host. It is mounted read-only, for this one run only.
- `<folder>/` is where the files land inside the repository, for example `strategy/`.
- `<repository>` is the name of the library repository. For the first import, give the name of your first project, because a document without a stored project then belongs to that project. Without `--repo`, the library is named `library`, and such documents belong to no project.

The command lists every file it will register before it writes anything.
It skips symbolic links and anything under a `.git` directory.

Running it a second time on an unchanged folder changes nothing: no commit and no new record.

### An install with two library repositories

An install made before the shared library can hold two or more library repositories. The import no longer creates a second one, but one that exists stays.

On such an install each project keeps the repository of its own name, as before:

- A project is connected only to the library repository that has its name.
- A project without a repository of its name has no library. The New PRD form proposes no folder for it, and says that it is not connected to a library.
- An approval or a decision names only a document of the project's own repository. A document of another repository is refused with `DOCUMENT_IN_ANOTHER_PROJECT`.
- An import into each existing repository works as before.

With exactly one library repository, every registered project is connected to it. With none, no project is connected.

---

## Story checks on Beta

In a project where Vertair records status (no external tracker), a story
no longer moves to `in-review` when its subtasks are `done`. When every
subtask is `done` and Beta runs them, ScrumMaster creates a check named
`Verify story: <id>` for the Quality Engineer. The check judges the running
application at the Beta address against the story's acceptance criteria.
It uses the code of the revision that Beta runs only to read it. A pass
moves the story to `in-review`, where it waits for you to accept it.
Open the story, and its card shows the acceptance view. Read each
criterion with the check's verdict, then accept the story or send it back.
Only that acceptance moves a delivered story to `done`.
To accept, your account must be in the group `assignable-users` (see
[Accounts](#accounts)).

A failed check creates a subtask "Fix story check: <story>" for an agent,
at most two for one story. A pull request's own check works the same way:
a failure sends the pull request back to its agent, and parks it at the
limit.

Neither check publishes a commit status, and no branch protection depends
on its verdict. A green build merges whatever the verdict says.

A project with an external tracker keeps the earlier behaviour.

### What the checks need first

The Quality Engineer asks Memory during a check, so it needs a Memory
credential. Setup does not issue one. Its token goes in the file
`services/memory/credentials/quality-engineer-agent`, named for the agent id
in `setup/modules/quality-engineer`. Without that file, each of its questions
to Memory is refused with "has no memory credential", and the check goes on
without the answers. The command that issues the credential and writes the
file is under "Where a memory credential's token goes." in
`docs/ClaudeInstructions.md`.

### Continuing a parked story

The next failed check after the second fix subtask parks the story. So does
a failure that names no failed criterion, or that no agent can be given.
The story keeps its status, and its card and its parking comment list three
ways to continue:

1. Add a subtask to the story. When it is delivered, it starts a new check.
2. Move the story by hand to `in-review`, then accept it in the
   acceptance view on its card. That overrides the check.
3. Cancel the story.

A story parked by its check has no **Resume** control. An item parked for
any other cause, such as a pull request at its limit, shows one: send a
comment first if you want to give the agent your words, then click
**Resume**.

### Running a failed check again

A check that ends without a verdict leaves one comment on the story, and
the story keeps its status. To run the check again, move the check
(`Verify story: <id>`) to `ready`. Or move the story by hand to
`in-review`, then accept it in the acceptance view on its card. That
overrides the check.

---

## Statuses and the lifecycle

A project's statuses stand on the **Tasks** view. The lifecycle stands in the **Ontology** view, under its tab **Lifecycle**. The menu has no **Workflow** page.

The old addresses of the Workflow page still open the new places, so a saved link still works:

| Old address | Opens |
|---|---|
| `#/workflow`, `#/workflow?tab=statuses` | The **Tasks** view, with the same project |
| `#/workflow?tab=lifecycle` | The **Lifecycle** tab of the **Ontology** view, whose own address is `#/graph?tab=lifecycle` |

The **Back** button then works as if you had opened the new address directly.

### The status strip

The strip **Status** stands above the board of the **Tasks** view. It has one button for each status, in the order of the columns:

- First the ten built-in statuses, from `proposed` to `failed`. Then the project's own statuses.
- Each button shows the status's number of cards under the filters that are set.
- An own status says which built-in status it refines, such as "refines in-review". It shows even when it has no items.

All statuses are on when the page opens. A tick marks a status whose column shows. A hidden one has an empty circle and its name struck out.

- Click a status that is on to hide its column. Click it again to show the column.
- The choice stands in the page's address, so a saved link keeps it.
- While the **Parked** filter is on, every status shows. The buttons cannot be pressed, and the strip says "Parked shows every status."

### Editing the project's own statuses

Click **Edit statuses**, beside the strip. The modal **Statuses of `<project>`** opens, with the editor of the project's own statuses. Add, change and remove a status there. Core refuses a change that it cannot make, and the editor shows its reason.

The editor's sentence "The Lifecycle tab shows how items move from one status to the next." links to the **Lifecycle** tab of the **Ontology** view.

The button needs one chosen project. When the project's own statuses cannot be read, the page says "The project's own statuses could not be read:" with the reason. The button still opens the editor.

### The filters of Tasks

The filters stand behind the button **Filters**, with a filter icon, beside the title **Tasks**. The modal **Filters** is closed when the page opens. Click the button to open it. It holds:

- **Project**. A change of project clears **Type**, **PRD** and **Feature**.
- **Type**, **PRD** and **Feature**.
- **Assigned to me**.
- **Parked**, with the project's number of parked items, such as "Parked (3)".

Beside the button stand the chosen project, such as "Project: vertair", and, while the modal is closed, each filter that is set, in words, such as "Type: story". Each has a button that removes it. **Clear filters** removes them all; the project and the status strip stay as they are.

The button shows how many filters are set. A screen reader names it "Filters", or "Filters, 2 set" when two are set. The project and the statuses do not count.

### What the Lifecycle tab shows

Open the **Ontology** view and click the tab **Lifecycle**, beside **Look up**.

The tab is read-only. It has two parts, one below the other:

- **Define**: the steps of the lifecycle that ships with Vertair, in their order. Click a step to see what it produces, its required sections, its work, its checks and its model.
- **Build and release**: the paths of a work item, from its first status to its last. Vertair allows exactly the moves in this part. You can read them here, but not change them. The drawing describes projects in which Vertair records the status.

The tab is the same whichever project is chosen. Each part is read on its own. When one cannot be read, it shows its error with **Try again**, and the other part still shows.

**Build and release** has six paths, in this order:

| Path | For | How it ends |
|---|---|---|
| **Story** | Stories | A person accepts it |
| **Part of a story** | Parts of a story | It closes itself when it runs on Beta |
| **Task or bug** | Tasks and bugs | It waits at "in-review" until a person closes it |
| **Release** | Releases | A person approves it, and production follows |
| **Decision** | Decisions | The person marks it done, or Vertair closes it once the answer is recorded |
| **Approval** | Approvals | The person approves it or sends it back |

An item of a type without a path of its own moves as a task does. The path **Task or bug** says so.

Below the paths stand two more parts:

- **What can happen on the way**: five groups that can interrupt a story, a part of a story, a task or a bug: **Waiting for another item**, **A question to a person**, **A usage limit**, **A failure** and **A cancellation**. Each group lists its moves and, under **The way back**, how the work goes on. A release and a decision can also wait for another item.
- **All moves**: closed at first. Click it to list the full sentence of every move, grouped by the kind of item. It also lists the moves that no path shows.

### Where a person approves

Seven places in the lifecycle wait for a person to accept or refuse a result. Each one stands in a box with the mark **Human Approval**. Click the box to open its text:

- **Who decides**.
- **How it is passed**.
- **How it is failed**, and **Where a failure leads**, for each way that it is failed.

Below the box stand the words of each failure, such as "Returns to in-progress.", whether the box is open or closed. A line at the side of the drawing leads from the box back to the step or status where the work goes on.

**Define** has three of them. Each stands below its step, with its name, and a person decides each one:

| Step | Name | How it is passed | How it is failed | Where a failure leads |
|---|---|---|---|---|
| 2, Draft the PRD | PRD approval | The person explicitly approves the document. | The document is revised until approval-blocking questions are resolved. | Returns to Draft the PRD. |
| 4, Draft feature docs | Approval of the feature documents | Every feature included in the build is approved. | Blocking questions stay open, or the features do not fit together. | Returns to Draft feature docs. |
| | | | The PRD has a gap. | Returns to Draft the PRD. |
| 7, Draft the build brief | Approval of the build brief | The human approves the build brief before any build agents launch. | The person does not approve it. | Returns to Draft the build brief. |
| | | | The PRD proves wrong. The audit runs again after its correction. | Returns to Draft the PRD. |
| | | | A feature document proves wrong. The audit runs again after its correction. | Returns to Draft feature docs. |

**Build and release** has four of them. Each stands below its status on its path, and a person decides each one. The texts name the move, as a move's button does:

| Path | Below the status | How it is passed | How it is failed | Where a failure leads |
|---|---|---|---|---|
| **Story** | `in-review` | From in-review to done. A person accepts every criterion of the story. | From in-review to in-progress. A person rejects a criterion, and the story goes back to work. | Returns to in-progress. |
| **Task or bug** | `in-review` | From in-review to done. A person can set any status of a task or a bug by hand. | From in-review to in-progress. A person can set any status of a task or a bug by hand. | Returns to in-progress. |
| **Release** | `in-review` | From in-review to done. A person approves the release candidate. | From in-review to cancelled. A person cancels the release before it is merged. | Ends at cancelled. A new item starts at proposed. |
| **Approval** | `ready` | From ready to done. The person approves the document. | From ready to cancelled. The person sends the document back. | Ends at cancelled. A new item starts at ready. |

When a failure ends the item, the status `cancelled` stands beside the box, and the line leads from the box to the first status of a new item.

### Reading a path

Click the name of a path to open it, and again to close it. A path reads from top to bottom:

- A **status** stands in a box, such as `ready`. Two statuses in one box, joined by "or", are both places where the path can be at that step.
- The **moves** between two statuses stand beside a line. Each reads "From `<status>` to `<status>`", with the sentence that says what causes it below.
- An **Event** is a box with a dashed edge and the mark **Event**, such as **Development** or **Beta**. It is something that happens between two statuses, not a move. Some events change no status, such as **The merge**.
- **Waits for a person** on a status means that the item stays at that status until a person acts. On a group of **What can happen on the way**, it means that the way back needs a person.
- A box with the mark **Human Approval** below a status is a place where a person approves; see [Where a person approves](#where-a-person-approves).
- Below the steps, a path can list its exceptions: the moves and events off its main line, such as a correction that Vertair prepares. A move that fails a gate, such as a story that a person rejects, stands at its gate and not among the exceptions.

Click a move to open its text directly below it:

- **Who**: who makes the move: a person, Vertair itself or the outside tool.
- **Why**: the sentence that says what causes it.
- **What can stop it**: the conditions that Core still checks before it makes the move, or "Nothing else is checked."

Click an event to open what happens in it, and the full sentences of the moves that belong to it. Clicking the same move or event again closes its text, and clicking another replaces it.

### A refused move

Core makes only the moves in the table. Who makes a move comes from where the change comes from, never from the name that the change gives as its actor:

| Where the change comes from | Who makes the move |
|---|---|
| The modal of the **Tasks** view and the other pages of Vertair, the administration form, and the outside interface | A person |
| An agent's command, and the moves that Core makes itself | Vertair itself |
| The outside tool | The outside tool |

When the table has no move for that kind of item, from that status to that status, by that maker, Core refuses the move. It writes nothing, and the item keeps its status. The reason names who tried what, for example:

> This move is not allowed: a person cannot move a release from "in-progress" to "done".

The statuses in the reason stand as the project stores them, a project's own statuses included. Core's log holds one warning for each refused move.

The reason stands where the change was sent:

- In the modal of the **Tasks** view, beside **Save**, and on the other pages of Vertair, where they show a refusal.
- In the administration form, as the error of the form.
- For the outside interface, in the answer: status 400, the error `VALIDATION_ERROR`, and the reason as its message.
- For an agent's command, in the one comment that a refused command leaves on the item.

Some moves follow from another move, such as the move of a parent when its last item is done. When the table refuses such a move, the first move stays and the item keeps its status. The item then gets one comment: the reason, and "A person can set the status by hand."

A change that goes to an outside tool, in a project whose status that tool records, is never refused by the table.

## Changing a work item

Click a work item in the **Tasks** view to open it in its modal. For every item that is not an open decision, the modal shows the item's record and the controls that change its status, its agent, its person and its links. An open decision shows its card instead; see [Answering decisions](#answering-decisions). A closed decision is treated as any other item.

The modal does not change an item's name, description, priority or parent. It does change a story's five story fields and any item's declared files and services; see [Completing the story fields and the declared files](#completing-the-story-fields-and-the-declared-files).

### What the modal shows

- **Agent** and **Person**: the two assignees, as two values. Each reads `nobody` when it is empty. An item with an agent is the agent's work.
- **Feature**, for a story and a subtask. A story shows its feature as a link, or **No feature**. The link closes this modal and opens the feature's modal over the **Features** view. A subtask has no feature of its own: it shows its story's feature as plain text. See [Changing a story's feature](#changing-a-storys-feature).
- **Story**, for a story: the five story fields under their names. An empty field reads "Not filled in". **Value hypothesis** and **Test measurement** show only when they hold text.
- **Files it will change** and **Services it will change**: the paths and the services the item declares. An item that declares none reads "None declared".
- **Links**: each link in words, with the other item's name and status. **Waits for** names an item that must reach `done` first. **Blocks** names an item that waits for this one. **Related to** names an item that is only related. A link of another kind, which Vertair writes itself, shows under its own name. Click a name to open that item.
- **History**: every change of the item, newest first, with its time, who made it, the field, and the old and new values. The section starts closed; click it to open it.

### Changing the status, the agent and the person

The modal has three choices, **Status**, **Agent** and **Person**, and one **Save**. **Agent** and **Person** also offer **Nobody**, which clears that assignee.

Core gives each list, so the modal offers only what Core accepts for the item:

- **Status** offers the project's statuses. A story is not offered `done`, nor a custom status that stands for it: a story reaches `done` through its acceptance (see [Story checks on Beta](#story-checks-on-beta)).
- A release has no **Status** choice. Its own panel moves it.
- **Agent** offers the agents installed for the project, and **Person** offers the people in the group `assignable-users`.
- A present value that is no longer offered still shows, and a save that does not touch it keeps it.

**Save** sends only the values you changed. It stays disabled until you change one, and while a save runs. The assignees are written first and the status after them, in one step. If Core refuses any part, nothing is saved. So you can choose an agent and `ready` and save once, and the move to `ready` sees the new agent.

Core still applies its own rules to the status. It refuses `ready` for a story with a blank story field, and for an item that waits for an item that is not `done`, cancelled and failed ones included.

A status set here is a move by hand, and the table of moves decides it; see [A refused move](#a-refused-move). The administration form and the outside interface count as moves by hand too. The outside interface is Core's HTTP interface under `/admin/work-items/`, such as `POST /admin/work-items/<id>/transition`. A script that works for a person calls it, and Core records its moves with the origin `external-api`. The actor that a script names does not matter: a move through the outside interface is always a person's.

While the chosen values would start or keep back an agent, one sentence shows above **Save**. It is information only, and the modal asks for no confirmation.

| When | The sentence |
|---|---|
| The new status is `ready` and the item will have an agent, or the status goes from `in-review` back to `in-progress` with an agent | "Saving this starts the agent `<agent>`, or queues it when other work holds the item." |
| The item is at `ready` already and gets an agent | "This item is already ready, so assigning an agent does not start it. Save another status first, and then ready." |
| The agent is cleared while the item is `assigned` or `in-progress` | "Work that has started goes on. No later step is given to this agent." |

When Core refuses a save, its reason shows beside **Save**, and every choice you made stays. When someone else changed the item since the modal read it, the modal reads it again and says "This item changed since it was read. Its present values are shown, and your choices are kept. Save again, or change them." When no answer arrives, the modal reads the item again and says that the change may or may not have been saved; check the values before you save again.

The controls show even to a person who may not change work items. Core then refuses the save, and its reason shows.

### Completing the story fields and the declared files

A story's five story fields, and the files and services of any item, can be filled in after the item was created. Use this to complete a story that was saved with blank fields, or to correct the files of a subtask that is held because its files overlap other work.

- The **Story** section of a story and the declared files and services each have an **Edit** button. A `done` or `cancelled` item and an open decision have none.
- **Edit** opens an editor with the same labels as the form **New work item**: **Behavior**, **Acceptance Criteria**, **Constraints**, **Edge Cases** and **Out of Scope**, or **Files it will change** and **Services it will change**, with one path or service on each line. **Value hypothesis** and **Test measurement** cannot be edited.
- The editor's save sends only the fields you changed. A field you did not touch keeps the value the item has, also when someone else changes it meanwhile.
- An empty list clears the files or the services. A blank line is dropped.

Core applies its rules to every edit:

- A story's filled field cannot be made blank once the story is past `proposed`. A blank field can be filled at any status that allows an edit.
- An item that is `done` or `cancelled`, or at a custom status that stands for one of them, cannot be edited.
- An edit needs the same permission as a change of the status.
- Every changed field gets one row in **History**.

An edit changes only the fields. It does not change the status or the assignees, and it starts, stops and messages no agent. While an agent works on the item, one sentence above the editor's save says so: an agent that has started does not see the new text. An edit of a held item's files counts at the next check of held work, so a held subtask whose overlap you remove starts then.

A story at `in-review` whose fields were blank can be completed this way, and then accepted in its acceptance panel. The panel reads the story again after each accepted edit, so it shows the new acceptance criteria.

When Core refuses an edit, its reason shows in the editor, and the text you typed stays. When someone else changed the item since the modal read it, the modal shows the newer text beside yours; save again, or change your text. When no answer arrives, the modal reads the item again and says that the edit may or may not have been saved; check the fields before you save again.

### Changing a story's feature

A story's modal has the button **Change feature** beside **Feature**. An open decision has none.

1. Click **Change feature**. The choice **Feature** opens, with the same choices as in the form **New work item**.
2. Choose a feature, or **No feature** to remove the story's feature.
3. Click **Save**, or **Cancel** to close the control. **Save** stays disabled until you choose another feature.

Core refuses a document that is not a Feature Specification, a specification that does not belong to the story's project, and a replaced one. The reason for another project names both projects; when the project of the specification is missing, it says so and names the projects of its PRD. Its reason then shows beside **Save**. A story whose present feature is replaced keeps it until you choose another one.

A change of the feature changes no status and starts no agent. It moves the story to its new feature in the **Features** view, and it gets one row in **History**.

### What a clear of the agent does not do

Choosing **Nobody** under **Agent** and saving changes the assignee only. It does not change the status, it does not stop a run that has started, and it does not remove a link.

- A run that has started goes on. It may still comment and move the item. No later step is given to the agent.
- An item at `proposed` or `waiting-on-dependency` starts no agent when it reaches `ready`.
- An item at `ready` waits for a person or a new agent. A held item at `ready` is not started.
- At `done`, `cancelled` or `failed` nothing changes.

### Adding and removing a link

Click **Add a link**. Under **Link**, choose **Waits for**, **Blocks** or **Related to**. Under **Find an item by name**, type part of the other item's name, then choose the item in the list, which shows each item's status. The list holds the project's work items, without the item itself. Click **Add link**, or **Cancel** to close the control.

A link to an item of another project is refused. A link that exists already is accepted and changes nothing.

Each **Waits for**, **Blocks** and **Related to** link has a **Remove** button, which removes the link at once, with no confirmation. The links that Vertair writes itself have no **Remove** button.

A link that you add or remove changes no status:

- An item at `ready` that gets a new item to wait for keeps its status. If no agent has started on it, it is held until the new item is `done`. A run that has started goes on.
- An item at `waiting-on-dependency` whose last open blocker you remove stays there. Set it to `ready` yourself.
- A held item at `ready` whose blocker you remove starts at the next offer of held work, when nothing else holds it.

Two items that wait for each other can never become `ready`. The modal shows both directions, so remove one of the two links.

When Core refuses a link, its reason shows beside the control. When no answer arrives, the modal reads the item again and says that the link may or may not have been added or removed; check the links before you try again.

---

## Documents by status

The **Documents** view shows the library's documents in a column beside the open document. At the top of the column, two buttons choose the list:

- **By status** shows the specifications in groups by their status. The view opens on it.
- **Folders** shows the folder tree, with the same functions as before.

The address holds the choice: `list=folders` means **Folders**, and no `list`, or another value, means **By status**. Opening a document from either list keeps the choice, and so does the browser's Back button. A link from another view that names only a document opens it with **By status**. A change between the lists does not close the open document, and an unsaved edit stays.

### The groups

**By status** shows **Needs your attention** first, then the status groups in this order. Each group heading shows the name, the number of its documents and one line about its meaning:

| Group | Line |
|---|---|
| **Draft** | A stub. A required section is missing or empty. |
| **WIP** | Every required section is filled. A decision or a spike is still open. |
| **Ready for Audit** | Every required section is filled, and nothing is outstanding. |
| **Audited** | The text has passed its audit and has not changed since. |
| **In Progress** | The work on it has started. |
| **Delivered** | All its work is done. |
| **No status** | Nobody has set a status. |

A group without documents does not show. **Delivered** and **No status** are closed at first, and the others are open. Click a group's heading to open or close it. The page keeps this until it is reloaded.

The list holds each Major-version PRD and Feature Specification that no other document replaces. A document stands in one group only, and Core works it out at each read:

- A Feature Specification with a story that has started stands where its feature stands: **In Progress** or **Delivered**. See [The three states](#the-three-states).
- A PRD whose features are all Delivered stands in **Delivered**. A PRD with at least one feature In progress or Delivered stands in **In Progress**. This holds only when its capability table can be read and the state of each of its features is known.
- Every other document stands in the group of its status. A status that is not one of the seven puts it in **No status**.

A row shows the document's title and its type. For a Feature Specification it also shows the title of its PRD. Rows are sorted by title, without regard to capital letters. Click a title to open the document. The open document's title shows in bold.

To give a document without a status the status of its header, see **The document statuses** in [Upgrading to the Features view](#upgrading-to-the-features-view).

### Needs your attention

This group lists the documents that wait for you. Each row shows the document's title and one word for each of its open items:

| Word | The item |
|---|---|
| **Approve** | An open approval of the document that is assigned to you. See [Approving a document](#approving-a-document). |
| **Review** | An open review of a PRD draft that is assigned to you. Each document of the draft shows. See [Requesting a new PRD](#requesting-a-new-prd). |
| **Decide** | An open decision that is assigned to you and links the document. A decision that is with the asker does not show. See [Answering decisions](#answering-decisions). |

Click a word to open its item in a modal over the view. The open document stays. Click the title to open the document. When nothing waits for you, the group says "Nothing needs your attention."

### When the list reads again

The list reads again when you open the **Documents** view, when you close an item's modal, when you set a document's status and when you merge. It does not read by itself in between.

When a read fails, the list says "Could not read the documents." and shows **Try again**. When only a part fails, it says "Could not read what needs your attention.", "Could not read the specifications of `<project>`." or "Could not read the specifications outside the projects’ repositories.", and shows the rest.

### On a phone

In a window narrower than 768 pixels, the column is a tray over the document:

- Choosing **Documents** from the menu shows the list at once, also when a document was open before.
- Opening a document shows the document in place of the list. The **Library** button returns to the list.
- A link that names a document shows the document, not the list. This holds also for the document that is already open behind the list.

A long title breaks onto the next line. Nothing in the list scrolls sideways.

### The projects of a document

An install has one library, and it can have several projects. A PRD and a Feature Specification belong to one or more of them. No other type of document has a project.

An install with one project shows no project anywhere, and no control for one.

**Where the projects stand.** With more than one project, they show in two places:

- The open document shows **Projects** for a PRD, or **Project** for a specification, under its status in **Facts in Vertair**. A specification without a project shows nothing there, and a PRD without one shows **Projects: none**.
- The list **Folders** shows the projects of each PRD and specification in its row.

A specification of a shared PRD that has no project of that PRD shows "project missing" in the place of the name.

**Which projects a document has.** The first rule that applies decides:

| The document | Its projects |
|---|---|
| A PRD with stored projects | Those, in their order. The first one is the PRD's first project. |
| A PRD without stored projects | The project that the library repository is named after, when there is one; otherwise none |
| A specification whose PRD belongs to one project | That project. It cannot be changed. |
| A specification of a shared PRD, with a stored project of that PRD | That project |
| A specification of a shared PRD without such a project | None: "project missing" |
| A specification without a PRD in the same library repository | The project that the library repository is named after, when there is one |

A *shared PRD* is a PRD with more than one project. An older PRD has no stored projects, so the second row gives its project. Its file is not changed.

**Who can change them.** A person who may change documents, the permission `artifacts.change_artifact`, as for a status. The link **Change projects** stands beside the projects when a change is possible: for a PRD in the library, and for a specification of a shared PRD. A person without that permission cannot read the library, so they do not see the link.

- For a PRD, tick one or more projects. The first one is marked "(first)", and **Make first** moves another one to the first place. The choice offers the connected projects and the PRD's present ones.
- For a specification of a shared PRD, choose one of the PRD's projects.

**Correcting a wrong project** of a PRD that has specifications takes three changes, because a project in use cannot be removed: first add the right project to the PRD, then change its specifications to that project, and then remove the wrong project from the PRD. Each change is made like this:

1. Open the document, and click **Change projects**.
2. Choose the right projects, or the right project.
3. Click **Save projects**. **Cancel** closes the choice.

**Save projects** stays disabled until the choice differs from the present projects. Each change adds a line to **History**: "Projects: `<new>` — by `<person>`, `<time>`, previously `<old>`". A refusal keeps the choice open, and Core's reason shows in the panel:

| Core says | What to do |
|---|---|
| the project `<project>` is in use by: `<titles>` | A specification on `main` belongs to the project you removed from the PRD. Add the right project to the PRD first, change that specification to it, and then remove the project. |
| the projects of its Major-version PRD: `<projects>` | A specification of a shared PRD needs one of the PRD's projects. Choose one of those named. |
| a Major-version PRD belongs to at least one project | Tick at least one project. |
| `<project>`, the name alone | The project is not registered, or it is not connected to the library. |
| only a Major-version PRD or a Feature Specification has projects | This document can have no project. |

One exception holds for a removal: a former project that is no longer registered can leave the PRD when one project remains. The specifications of the PRD then belong to that project.

When a specification gets another PRD, it keeps its project if the new PRD has that project. Under a PRD of one project, it takes that project. Under another shared PRD, the same change must name one of its projects.

A merge into the library can give the projects of a new PRD and of its new specifications. A new PRD without projects stores none, and the table above decides its projects. A new specification of a shared PRD must name one project of that PRD, or the merge is refused and nothing is committed.

---

## Following features

The **Features** view, in the header between **Overview** and **Tasks**, shows how far each feature of a project has come.

A *feature* is one capability of the project:

- Most features have a *Feature Specification*, a document in the library that describes the capability.
- A PRD can also plan a feature in its capability table before the feature has a specification. Such a row shows as a feature too, with no specification yet.
- A story *counts* for a feature when its **Feature** field names the feature, it is not deleted, and its status is not `cancelled`.

### The view

Each feature is a card. The card shows:

- The feature's name. Click it to open the feature's modal.
- The title of its PRD, which opens the PRD over the view, or **No PRD**.
- How many of its stories are done, as "3 of 5 stories done", or **No stories**.
- Its marks; see [The marks](#the-marks).

Above the cards are these controls:

| Control | What it does |
|---|---|
| **Project** | Chooses the project. It shows only when there is more than one. |
| **PRD** | Shows only the features of one PRD. **All** shows every feature, and **No PRD** the features that no PRD governs. |
| **Show replaced features** | Also shows the features whose specification another document replaces. They carry the mark **Replaced**. Without it, they stand in no group and in no count. |

No control in the view sets a feature's state. The page of an approved build brief can start the features that it covers, and the start sets them In progress; see [Starting a build](#starting-a-build). A person who may request can ask for a merge of planned features; see [Merging features](#merging-features).

Two notes can show above the cards:

- "The capability table of `<PRD>` cannot be read: `<reason>`." Features that the table plans and that have no specification yet may then be missing.
- "3 stories name no feature." The link opens the **Tasks** view with the project's stories that have no feature. Give each one its feature in its modal; see [Changing a story's feature](#changing-a-storys-feature).

On a narrow screen, below 768 pixels, one group shows at a time. The buttons **Planned**, **In progress** and **Delivered** choose it, and each shows its count. **In progress** shows first.

### The three states

The cards stand in three groups: **Planned**, **In progress** and **Delivered**. Core works out each feature's state at each read, and the first rule that applies decides:

| Rule | The feature has | State |
|---|---|---|
| 1 | Counted stories, and all of them are `done` | **Delivered** |
| 2 | Counted stories, and at least one has started: its status is anything but `proposed` | **In progress** |
| 3 | Counted stories, all at `proposed` | **Planned** |
| 4 | No counted story, and no specification yet: a row of its PRD's capability table | **Planned** |
| 5 | No counted story, and its specification has the status Delivered | **Delivered** |
| 6 | No counted story, and its specification has the status In Progress | **In progress** |
| 7 | No counted story, and its specification has another status | **Planned** |
| 8 | No counted story, and its specification has no status | None |

A custom status counts as the standard status it stands for. So a custom status that stands for `done` counts as `done`.

### Features without a status

A feature of rule 8 stands in no group. Below the groups, one line counts them: "2 features have no stories and no document status". Click **List them** to show their cards, and **Hide them** to hide them again.

Such a feature often shipped before its stories were linked to it. The fill in [Upgrading to the Features view](#upgrading-to-the-features-view) can link its stories, or set it to Delivered from a release note or an audit. The fill of the document statuses in the same part can give its specification the status that its header names, and the feature is then **Planned**.

### The marks

A card can carry two marks, beside **Replaced**:

- **Needs attention**: something holds at least one counted story or one of its subtasks. The feature's modal names each cause.
- **Shipped in `<version>`**: every counted story shipped in a release.

**Needs attention** has three causes. Each holds for the story or for any of its subtasks that is not deleted or `cancelled`:

| Cause | When it holds |
|---|---|
| **Open decision** | An open decision affects the item. See [Affected items](#affected-items). |
| **Blocked** | The item is parked, or its status is `needs-clarification` or `failed`. An item that only waits for another item is not blocked. |
| **Failed check** | The story is not `done`, and its last story check ended with `fail`, `ambiguous` or `unverifiable`. |

**Shipped in** needs all of these:

- The feature has at least one counted story.
- Each counted story is named in the contents of a release that has been deployed and is not deleted.

A story ships in the first such release that names it. The mark names the latest of these releases, by its tag, or by its version when it has no tag. In every other case the mark does not show. So it stays empty for every feature that shipped before Vertair's release screen was used, because no release then named its stories.

For the project that this install itself runs, the mark also says whether this install runs that release: "Shipped in v1.4.0, running here", or "not yet running here". This needs the setting `VERTAIR_RELEASES_PROJECT`; see [Upgrading to the Features view](#upgrading-to-the-features-view). For every other project the mark names the version only.

### The feature's modal

Click a feature's name to open its modal over the view. It shows, from the top:

- The state and the reason for it, such as "In progress. 2 of 5 stories are done."
- The marks.
- Each cause of **Needs attention**, as "Blocked: `<item>`". Click the item to open it.
- **Specification** and **PRD**. Each opens its document over the modal. A feature with no specification shows "No specification yet".
- **Replaces** and **Replaced by**: the features that this one replaces, or that replace it. Click one to open it.
- The build briefs that cover the feature, each as a link, or a sentence that no build brief covers it yet. See [Starting a build](#starting-a-build).
- **Stories**: each story, cancelled ones included, with its status, its subtasks and their statuses, its open decisions, its pull requests, and the verdict of its last check. Click a story, a subtask, a decision or a verdict to open that item over the modal.
- The tokens that the feature's stories and their subtasks used: "Tokens: 120,000 input, 8,000 output, 15,000 cache write, 900,000 cache read." A planned row of a capability table shows no tokens.

A change you save in an item's modal reads the feature again. **Close**, Escape or the browser's Back button closes the feature's modal.

A document opens in its own modal, with its text. **Open in Documents** opens it in the **Documents** view, and **Close** returns to the feature.

### The delivery check

Core can create a task that asks the PM Drafting Agent to set a document to Delivered. This *delivery-check task* is named `Delivered check: <story>`. It starts the agent at once, and the agent's turn uses tokens.

Core creates the task only when a person accepts the last open story of a feature or of a PRD, and only when one of these holds:

- The feature's specification has the status In Progress, and every work item that names it is `done`.
- The PRD that governs the feature is a Major-version PRD that is not Delivered, and every Feature Specification that it governs, a replaced one included, has stories, all of them `done`. A PRD without a status counts as not Delivered.

In every other case Core creates no task. It also creates none:

- in a project that does not have `pm-drafting-agent` in its list of agents;
- in a project with an external tracker;
- while an earlier delivery-check task for the same story is open.

---

## Answering decisions

A decision is a question that an agent or a manager puts to a person, with numbered options.
A decision is a work item of its own type, `decision`. The **Type** filter of the **Tasks** view, behind its button **Filters**, finds decisions by that type. Vertair starts no agent for a decision, and the modal offers no agent for it. The task that carries the answer on to an agent stays a `task`.
The **Decisions** view, in the header beside **Tasks**, lists the open decisions. Open one to see its card.

Each decision has a number, shown on its card as **Decision 7**, for example.
One series of numbers covers every project. A decision keeps its number for good: an answer, a close or a new assignee does not change it.

When the card opens, it shows no text box. The card has one box, and it opens where you ask for it.

To answer with an option and no reason, click the option. One click on an option sends it.
If an open box holds text, that text goes with the option as your reason.

To answer with an option and a reason:

1. Under the option, click **Add a reason**. The box opens under that option, with any text you typed, and the cursor is in it.
2. Write your reason in the box **Your reason for option N**.
3. Click **Send option N with this reason** right below the box. It works with an empty box too.

For **Need more info**, the button under the option is **Say what is unclear**. The box is then **What is unclear**, and its button **Send Need more info with this text**.

When no option fits, click **Other** after the last option. The box **Your answer** opens below it, with the button **Submit** right below the box.
Write your answer and click **Submit**. **Submit** stays disabled while the box is empty.
If the box is under an option, click **Other**. The box moves under **Other** with its text.

**Cancel**, beside the send button, closes an open box and clears its text.
Text moves with the box from one place to another.

Under each option, and under **Other**, the card says what that answer does, before you click: **Closes the decision** or **Goes back to the asker**. The send button of an open box has the same words under it.
An option goes back to the asker when the asker marked it as one that settles nothing. **Need more info** always goes back. Every other option, and **Other**, closes the decision.

- **Closes the decision**: your answer settles the question. Vertair writes the record of your answer and then closes the decision, and the held work goes on.
- **Goes back to the asker**: your answer settles nothing. The decision goes back to the asker, who puts the decision again. The work it holds stays held and does not change its status.

The **Outcome** part of the card then shows what became of your answer, and **Refresh** reads it again.

A decision that went back shows **With the asker** on its card, with your answer and its time, and "The asker will put the decision again." The card then offers no control for an answer and no **Mark done**. When the task that reads your answer has stopped, the card adds "The task that reads your answer has stopped" and the link **Open the record task**.
The **Decisions** view lists such decisions in a second part, **With the asker**, below the others. Each row shows the question, your answer and the time of the answer, and opens the card. The newest answer stands first. **Project** and **Assigned to me** apply to both parts, and the part is absent when it has no row.

### Affected items

A decision can affect work items. The card and the decision's row in the **Decisions** list show them under **Affects**.
Each item shows its link, its name, **Type**, **Status** and its full UUID. **Copy UUID** copies the UUID.
Click the name to open the item.

The link says how the decision affects the item:

| Link | What it means |
|---|---|
| **Blocks** | The decision holds the item. The item waits until the decision is closed. |
| **Relates to** | The decision only relates to the item. It does not hold it. |

A decision that affects no item shows no **Affects** part.

When the asker puts a decision again, the new decision takes over the work. Each item that the earlier decision blocks is then blocked by the new one, and the earlier decision is cancelled. No item changes its status, and each one waits until the new decision is closed.
The card of the earlier decision keeps the link **Open the newer decision**. It shows in the **Decisions** view with **Include closed decisions**.

### Mark done

After an answer that closes the decision, Vertair writes the record of the answer and closes the decision in the same step. No agent can close a decision. The held work then goes on.
The assignee can close it earlier with **Mark done**. There is no confirmation step. The record is still written afterwards, and a second close changes nothing.
When the task that writes the record stops, the card says **Recording has stopped**, and the decision keeps your answer and stays open. The held work waits until that task is started again and its record is stored, or until the assignee presses **Mark done**.
Once it is closed, the agent that continues an affected item gets the decision and its answer in its prompt.
This holds for **Blocks** and for **Relates to**. The answer to a decision that is still open reaches no agent.

**Mark done** is on the card and in the decision's row of the list. It shows only when all of these hold:

- You are the decision's assignee.
- The decision is open.
- The decision has an answer, or a record of its answer.
- The decision did not go back to the asker.

Your own answer, sent with **Submit** under **Other**, shows **Mark done** too.
An answer that chose **Need more info**, or a comment that is neither an option nor your own answer, gives no **Mark done**. Neither does a decision with no answer yet.
A decision that went back cannot be marked done. Core refuses it with "This decision went back to the asker, so it cannot be marked done."
If Core refuses the close, its reason shows beside the button.

---

## Approving a document

An approval asks one person to approve one version of one document in the library. A session or a PM Agent asks for it and names the person. The approval is a work item of the type `approval`.

An approval of any project can name any document of the library, when that project is connected to the library. The document's own projects do not matter: an approval of the second project can name a document of the first project, or one without a project. The documents of a decision follow the same rule. On an install with two library repositories, a document of the other repository is refused with `DOCUMENT_IN_ANOTHER_PROJECT`: "The document `<id>` belongs to the project `<repository>`, not to `<project>`." See [An install with two library repositories](#an-install-with-two-library-repositories).

The **Type** filter of the **Tasks** view, behind its button **Filters**, finds your approvals. The **Decisions** list shows no approval. Click an approval to open it in its modal.

### What the card shows

The modal shows the approval's card under the heading **Approval**, in the place of the description. The history, the links and the comments stay. The modal offers no control for the status, the agent, the person or the links.

The card shows, in this order:

1. **Document**: the document's path, as a link that opens the document. When the document is no longer in the library, the path is plain text, with "This document is no longer in the library."
2. **Version**: the first 10 characters of the commit that the approval is for.
3. **Asked by**, with the name of who asked and the time.
4. **This approval allows**: what an approval allows, as the one who asked wrote it.
5. **This approval does not allow**: what it does not allow, as the one who asked wrote it.
6. The state of the approval, and the buttons.

| State | What the card says | Buttons for the assignee |
|---|---|---|
| Open | Nothing | **Approve**, **Send back** |
| Changed | "The document has changed since this approval was requested. It cannot be approved. Send it back, and ask for a new approval." | **Send back** |
| Approved | "Approved by <name>, <time>. Version <commit>." | None |
| Sent back | "Sent back by <name>, <time>." and the sentence that was sent, below it | None |
| Closed | "This item was closed without an answer. Nothing was approved." | None |

### The two buttons

**Approve** sends at once. No second question follows. The approval closes as `done`, and an item that waits for it can start.

**Send back** opens a form with the box **What is wrong?**, and the cursor is in the box. Write what is wrong, and click **Send back** under the box. An empty box sends nothing, and the form says "Write what is wrong." **Cancel** closes the form, and the cursor goes back to the first **Send back**. A sent-back approval closes as `cancelled`, and an item that waits for it does not start.

While an answer is sent, every button is disabled, and a second click sends nothing. After the answer, the card shows the new state.

If Core refuses the answer, the card shows Core's reason and keeps the text you wrote. If the answer is lost on the way, the card reads the item again and says "The approval may or may not have been answered. The item was read again."

An answer does not change the document, its status or the library. Nothing else happens by itself after an answer. The session or the agent that asked reads the answer and acts on it.

### A changed document

An approval is for the version that the card names. When the document's content changes after the request, the approval cannot be approved. Every change counts, even a change of only spaces. The card then says "The document has changed since this approval was requested. It cannot be approved. Send it back, and ask for a new approval." It offers only **Send back**.

A document can also change while the card is open. **Approve** is then refused with Core's reason, the card reads the item again, and **Approve** goes away.

### Who can answer

Only the approval's assignee can answer it. This holds for an administrator too. Anyone else sees no button, and the card says "Only <assignee> can answer this approval."

An admin can give the approval to another person. The new assignee then answers it. An approval always has a person.

### A status change approves nothing

Only **Approve** approves. The status of an approval cannot be changed by hand, not in the modal, not in the admin and not through the API. An approval cannot be deleted either. To close a wrong request, its assignee sends it back.

A comment on an approval answers nothing.

An earlier release does not know approvals, and there a person can close an open approval with a status change. That approves nothing. This release shows such an approval as "This item was closed without an answer. Nothing was approved." See [Upgrading to decision and approval types](#upgrading-to-decision-and-approval-types).

---

## Requesting a new PRD

You can ask the PM Drafting Agent to write a new PRD.

### Where the form opens

Open the **Features** view and click **New PRD**, beside its title. The form **New PRD** opens with the project of the view chosen.
The button shows even when the project has no features yet, while the view loads and after a failed read. The **Tasks** view has no **New PRD**.

### The form

| Field | What you write |
|---|---|
| **Project**, or **Projects** on an install with several | The project the PRD belongs to. You can choose another one here. With several projects, tick one or more; see below. |
| **Title** | The PRD's title, on one line. |
| **Folder** | Where the PRD goes: the name of a library repository, a slash, and the path inside it. The form proposes a folder from the title until you edit the field. |
| **Brief** | What the PRD should cover, in your own words. |

Every field must hold text. **Save** stays disabled until it does.

**Several projects.** On an install with more than one project, **Projects** is a list of checkboxes, one for each project. The project of the view is ticked when the form opens. Tick every project that the PRD belongs to.
When two or more are ticked, the choice **First project** shows. The first one you ticked is first until you choose another one there. The request names the first project, then the others in the order you ticked them.
On an install with one project, **Project** is one choice, as before.

**The folder.** The proposed folder lies in the library repository that the first project is connected to. With one library repository, every project is connected to it.
It sits beside the folder of that repository's last PRD, whichever project that PRD belongs to, or under `prds` when the repository holds none.
When the first project is not connected to a library, the form says "`<project>` is not connected to a library. Name a folder in a library repository: its name, a slash, and the path inside it." You then name the folder yourself.
A folder that already holds a PRD is refused when you save.

**The reasons the form shows.** Only the first project must pass the checks of [What a project needs first](#what-a-project-needs-first). When it fails one, the form keeps the project, shows "A PRD cannot be requested for `<project>`:" and the reason, and shows no **Save**. Choose another first project, or give the project what it lacks.
A project that is not first needs no drafting agent. It must be connected to the repository of the folder. Otherwise Core refuses the request when you save, with `PROJECT_NOT_CONNECTED`: "The project `<project>` is not connected to the library repository `<repository>`."
A request of one project accepts a folder in any library repository.

If no answer arrives to **Save**, click **Save** again. The same request is sent, and it does not make a second one. The projects and their order are part of the request, like every other field.

### What happens after the request

1. Core creates a drafting task, `Draft Major-version PRD: <title>`, for the PM Drafting Agent. It belongs to the first project and opens in that project's **Tasks** view. With several projects, its description has the line `Projects: <first>, <second>`.
2. The agent writes the draft. It may also ask a question, or stop.
3. When the drafting task is done, needs an answer, fails or is cancelled, you get a review task, `PRD draft: <title>`, assigned to you.

Open the review task. Its panel says where the draft stands, links the drafting task, and lists the draft's documents.
When the agent asked a question or stopped, the panel also shows its last comment.

### Ending the review

There are two ways to end the review. They show only to you, and only once the agent has stopped.

- **Finish review** closes the review task. It does not change the document's status. When the agent asked a question or stopped, finishing gives the request up.
- **Send back** opens a box: **What should change?** for a ready draft, **Your answer** for a question or a stopped draft.
  Write your comment and click **Send to the agent**.
  The comment goes to the drafting task, which starts again. When the agent stops again, you get a new review task.

A request and each send-back start a paid agent turn.

### What a project needs first

New projects start without the PM agents. The form then refuses the request: it shows `A PRD cannot be requested for <project>:` and the reason, in place of **Save**.

| What | Where | Without it |
|---|---|---|
| `pm-drafting-agent` in the project's list of agents | `services/scrummaster/registry/projects.json`. Then restart Core, ScrumMaster and `pm-agents`: they read the list only when they start. | The form refuses the request. |
| `pm-adjudicating-agent` in the same list | The same file and the same restarts. | The drafting agent hands each question that no source answers to this agent. It puts the question to a person as a decision and records the answer. Without it, a draft that raises such a question cannot go on. |
| A library credential for each of these agents | Issue it with Core's command `python manage.py issue_library_credential --class agent --name <agent id>`. Store the token in `services/pm-agents/credentials/<agent id>`, then restart `pm-agents`. | Core does not check it, so the form accepts the request. A missing credential shows only when the draft stops. |
| A library repository with a working tree | One library serves every project: when the install has one library repository, every registered project is connected to it, and nothing needs to be set. See [Import an existing folder of documents](#import-an-existing-folder-of-documents) for the first one. | The form proposes no folder, and Core refuses the folder when you save. |
| A person who may ask | An account that may change documents and add work items, and is in the group `assignable-users` (see [Accounts](#accounts)). | The form refuses the request. |

A project with an external tracker cannot take a request either, because Core does not record its work items.

---

## Merging features

You can ask the PM Drafting Agent to merge planned features into one. The agent writes the new Feature Specification, and you review it. Nothing changes before you accept the draft.

### Who sees the button

The button **Merge features** shows only to a person who may request a new PRD for the project. The project needs what a PRD request needs; see [What a project needs first](#what-a-project-needs-first). Without it, the button does not show.

A feature can be chosen only when it is **Planned** and not replaced. The features of one request must belong to the same PRD and to the project of the request, and that PRD's capability table must be readable. The selection offers only the features of the project that the **Features** view shows. A planned row of a shared PRD belongs to each project of the PRD.

### Requesting a merge

1. Open the **Features** view and choose the project.
2. Click **Merge features**. The selection turns on: each Planned card that is not replaced gets a checkbox, and a bar says how many features are chosen.
3. Tick the features to merge. **Continue** is enabled once two or more are chosen. **Cancel** ends the selection.
4. Click **Continue**. The form **Merge features** names the chosen features.
5. In **What should the merged feature achieve?**, write what you want, or leave it empty. The field is optional.
6. Click **Request the merge**. **Cancel** returns to the selection, with your choice.

### After the merge request

When Core accepts the request, the form says "The agent is drafting. You get a review task when it stops." **Open the drafting task** opens it, and **Close** closes the form.

1. Core creates one drafting task, `Draft Feature Specification: <title>`, for the PM Drafting Agent. The title is `Merge <feature> + <feature>`.
2. The agent writes the new specification in the folder `features` beside the PRD. It may also ask a question, or stop.
3. When the drafting task stops, you get one review task, `Feature draft: <title>`, assigned to you.

Until you accept the draft, nothing changes: the old specifications, their metadata and the PRD stay as they are. The new document waits in the library as a document without a type.

A refused request keeps your choice and your text, and shows Core's sentence. The common refusals:

| Core says | What to do |
|---|---|
| The feature is not Planned, or is replaced by a newer specification. | Choose another feature. Only Planned features that are not replaced can be merged. |
| The features belong to more than one PRD, or a feature has no PRD. | Choose features of one PRD. |
| `FEATURES_OF_TWO_PROJECTS`: "The feature `<name>` belongs to the project `<other>`, not to the project `<project>` of the request. Features of two projects cannot be merged." | Choose features of the project of the request only. |
| `FEATURES_OF_TWO_PROJECTS`: "The feature `<name>` belongs to no project: its project is missing. Its PRD belongs to the projects `<projects>`, and the request is of the project `<project>`." | Choose the project of that specification on its document (see [The projects of a document](#the-projects-of-a-document)), then request again. |
| The capability table of the PRD cannot be read. | Repair the PRD's capability table, then send the request again. |
| The feature is in another open request. | Finish that request first. **Open the drafting task** opens it. |

If no answer arrives, the form says so. Send the request again: the same request is sent, and it does not make a second one.

A request and each send-back start a paid agent turn.

### Reviewing a feature draft

The review task shows in the project's **Tasks** view, assigned to you. Open it to see its panel in the work item modal.

The panel shows:

- Where the draft stands, and a link to the drafting task with its status.
- The agent's last comment, when it asked a question or stopped.
- What was asked: a merge of these features into one.
- The features of the request. A feature with a specification links to it, and a planned row with no specification shows "(no document)".
- Each old specification that has no numbered requirements, with "This specification has no numbered requirements, so Core did not compare it."
- **Requirements left out**: each old requirement that the draft does not carry over, with its specification, the reason, and the PRD passage that the draft names for it, or "No PRD passage".
- **New documents**: the new specification, as a link that opens it in the **Documents** view.
- The first reason why the draft cannot be accepted, when there is one.

The new specification has a section "Where the old requirements went". Its table says, for each numbered requirement of the old specifications, which requirement of the new specification takes it, or why it is left out. Core compares this table with the old specifications.

### The three actions

The actions show only to you. **Send back** and **Close without accepting** show once the agent has stopped. **Accept** shows only while Core finds nothing that stops the acceptance.

- **Accept** asks for a confirmation: "The old specifications are marked as replaced, and the PRD's capability rows name the new ones. This does not approve the new specification." Click **Accept** again to accept, or **Cancel**.
- **Send back** opens a box: **What should change?** for a ready draft, **Your answer** for a question or a stopped draft. When the panel shows a reason why the draft cannot be accepted, the box starts with that sentence, and you can change it. Click **Send to the agent**. The drafting task starts again, and when the agent stops again, you get a new review task.
- **Close without accepting** closes the review task. It changes no document. The draft stays in the library as a document without a type.

### When the draft cannot be accepted

When Core finds a reason not to accept, the panel shows the sentence and does not show **Accept**. The panel shows no such sentence while the agent works, after the agent stopped without a finished draft, or once the review is closed. In the first two cases, the panel's heading says where the draft stands. The same check runs again when you click **Accept**, so a refusal can also show after the click. The reasons, in plain words:

| Reason | What to do |
|---|---|
| The agent is still working on the draft. | Wait until the drafting task stops. |
| The project's work items are kept in another system. | The draft cannot be accepted in this project. |
| The drafting task stopped without a finished draft. | Send it back with your answer, or close without accepting. |
| The draft is not complete: a merge needs exactly one new document, and it must be a Markdown file on `main`, without a type, in the request's folder, with a file name that a link can hold: no space, no round bracket and no other character that a link cannot hold. | Send it back. The box starts with Core's sentence. |
| An old specification cannot be read from `main`: its file is gone, or it is not text. | Restore it on `main`, then accept. |
| A requirement of an old specification is missing from the table "Where the old requirements went", or a row of the table is wrong. | Send it back. |
| The PRD still holds what the draft drops: a goal or an acceptance criterion that the new specification does not claim, or the passage of a left-out requirement. | Amend the PRD first, then accept. Or send the draft back. |
| A feature of the request is no longer Planned, is replaced, or belongs to another PRD or another project now. | Close without accepting. Request again if you still want the change. |
| The capability table of the PRD cannot be read. | Repair the PRD's capability table, then accept. |
| The library's working copy holds edits that are not merged. | Merge them or undo them first, then accept. |
| The documents changed while the acceptance waited. | Click **Accept** again. |
| This review is closed without an acceptance. | Nothing can be accepted here any more. Request again if you still want the change. |

### What an acceptance changes

An acceptance makes these changes together, and closes the review task:

- The new document becomes a Feature Specification with the status Draft, governed by the PRD. It belongs to the project of the request. Under a shared PRD, Core stores that project on it.
- The old specifications are marked as replaced by the new one. The **Features** view lists their features only when **Show replaced features** is on, with the mark **Replaced**.
- The PRD's capability table names the new specification in place of the old ones. Core commits this change to `main`.
- Every story of the old features moves to the new feature.

The acceptance does not approve the new specification. Review and approve it as you would any draft.

---

## Starting a build

You start a build when its build brief is approved. One start requests the stories of every feature that the brief covers: it asks the PM Drafting Agent to write them. A person's start sets each covered specification to In Progress. A feature also shows In progress when one of its stories has started.

### What a start does

The start makes two changes together. Core creates one task for the agent that writes the stories, `Write stories: <brief>`, assigned to `pm-drafting-agent`. The task belongs to the project of the specifications that the brief covers, and the stories get the project of that task. The task starts the agent at once, and the agent's turn uses tokens.

Core also sets every feature that the build brief covers to In progress: each one's specification gets the status In Progress.

The stories come from the agent. It creates each story `proposed`, linked to the build brief. A `proposed` story starts nothing by itself. A story starts only when a person moves it to `ready`.

The start creates no story itself and moves no story.

### Where the button is

The button **Start this build** is on the page of the build brief: open the brief in the **Documents** view. The start stands directly under the document's status. It shows only for a document of the type Build Brief.

No other place starts a build. The feature's modal links to each brief that covers the feature, and the link opens the brief's page; see [The feature's modal](#the-features-modal).

The page lists every feature that the brief covers, in the order of the brief. Each line gives the feature's name, its state and the status of its specification, as "Login — Planned, Ready for Audit". A feature without a state shows **No state**, and a specification without a status shows **No status**. Click a name to open the feature in the **Features** view.

The button **Start this build** shows below the list when the start is offered. Otherwise the page shows the sentence that says what is missing; see [When the start is not offered](#when-the-start-is-not-offered). When the brief was started before, the link **Open the story-writing task** follows the sentence.

The button shows to a person who may add work items. That person need not be in the group `assignable-users`, because the start assigns nothing to them. When only the permission is missing, the page shows "Starting a build needs the permission workitems.add_workitem." in place of the button.

The project of the covered specifications needs `pm-drafting-agent` in its list of agents, and it must record its work items in Core; see [What a project needs first](#what-a-project-needs-first).

### When the page reads the start

The page reads the start from Core when the brief opens, when the **Documents** view becomes active again, after you set a status, after a merge in the view, and after a start or a refusal.

Core reads the brief on `main`, in its library repository. Text in the editor that is not merged to `main` changes nothing here. Merge the brief first, and the page reads it again.

When a read fails, the page shows its sentence and no button. The document stays usable.

### What must be true first

The button shows only when all of these hold, in this order:

1. The brief is not replaced.
2. No start of this brief was made before.
3. The brief is approved, and its approval is merged to `main`.
4. The brief covers at least one feature.
5. No covered feature is In progress or Delivered.
6. No covered feature has a story. Cancelled stories do not count.
7. Every covered specification has its project: none shows "project missing".
8. All covered specifications belong to one project. Replaced specifications do not count.
9. Every covered specification has the status Ready for Audit or Audited.
10. The project of the specifications and the person may start it: `pm-drafting-agent` is enabled, the project records its work items in Core, and you may add work items.

A brief *covers* a feature when a cell of its column "Specs and REQ ranges" links to the feature's specification. A relative link is read from the brief's folder. A link to a web address, to another type of document or to a replaced specification covers nothing. Two links to one specification count once.

A brief is *approved* when its header says so. The header is the text before the first heading of the second level, `##`. Core reads two rules, in this order:

1. A row **Approved by** with a value. The value must not be empty, must hold no placeholder in angle brackets such as `<name>`, and must not start with a dash, "Not yet" or "Pending".
2. Else a row or a line **Status** or **Document status** whose value starts with "Approved".

Bold and code marks in the value do not matter.

Two approved briefs can cover one feature. Either can start, but only the first start goes through. It sets the shared feature In progress, so the other brief then shows "This feature is not Planned: …".

### The confirmation

Click **Start this build**. A confirmation opens in its place. It says:

- "Agents will start and use tokens."
- The approval, quoted from the brief's header: the value that made it approved.
- **The brief covers:** every feature that the start sets In progress.

Click **Start** to start, or **Cancel** to close the confirmation. The confirmation keeps what it showed when it opened, and **Start** sends exactly those features. A second press on **Start** while the answer is awaited sends nothing.

Core compares the features that you confirmed with the brief on `main`. When a feature was added to the brief or removed from it in the meantime, Core starts nothing and answers "The features of this build brief changed. Check the list and press again." The page then lists the present features, and the next confirmation shows them.

### After the start

When Core accepts the start, the page says "The stories are requested." with the link **Open the story-writing task**.

The page reads the start again. Each covered feature is now **In progress**. When you open the brief again later, the page shows "The stories of this build brief are already requested." with the link to the task, and no button.

A second start of one brief makes no second task. Each brief has only one start, so a repeat answers with the same task.

When no answer arrives, the confirmation stays and says "No answer arrived, so the start may or may not have been made. Press "Start" again: the same start is sent, and it does not make a second one." Press **Start** again.

A refused start closes the confirmation and shows Core's sentence. The page reads the start again, so the next confirmation lists the present features.

### When the start is not offered

The page shows the first sentence that holds, in the order of [What must be true first](#what-must-be-true-first). A sentence about features or specifications names each one that fails, in the order of the list. The sentences:

| The page says | What to do |
|---|---|
| This build brief was replaced. | Nothing starts here. Open the brief that replaces it. |
| The stories of this build brief are already requested. | The brief was started already. **Open the story-writing task** opens the task. |
| The story-writing task for this brief was deleted, so this brief cannot be started again. Create a story-writing task for this brief by hand. | Do what the sentence says. |
| This build brief is not approved yet, or its approval is not merged. | Approve the brief in its header, and merge it to `main`. |
| This build brief covers no feature. | Link each feature's specification in the brief's column "Specs and REQ ranges", and merge the brief to `main`. |
| This feature is not Planned: `<name>` (`<state>`). With more than one: These features are not Planned: `<name>` (`<state>`), `<name>` (`<state>`). | A start writes stories only for Planned features. Remove the named features from the brief. When a named feature is In progress and has no story, you can set its specification to Ready for Audit instead. |
| This feature already has stories: `<name>`. With more than one: These features already have stories: `<name>`, `<name>`. | Move those stories to `ready` when they are complete, or remove the features from the brief. |
| The project of this specification is missing: `<name>`. Choose its project there. With more than one: The project of these specifications is missing: `<name>`, `<name>`. Choose the project of each there. | Open each named specification, and choose its project; see [The projects of a document](#the-projects-of-a-document). |
| This build brief covers specifications of the projects `<first>`, `<second>`. Write one build brief for each project, and have each approved. | Split the brief: write one brief for each project, and have each approved. |
| This specification is not ready to build: `<name>` (`<status>`). With more than one: These specifications are not ready to build: `<name>` (`<status>`), `<name>` (no status). | Give each named specification the status Ready for Audit or Audited. |
| The agent pm-drafting-agent is not enabled in the project `<project>`. You cannot start a build there. | Add `pm-drafting-agent` to the project's list of agents; see [What a project needs first](#what-a-project-needs-first). |
| project is in Jira mode — starting a build from origin "admin-ui" is refused; … | A project with an external tracker cannot start a build here. |
| Starting a build needs the permission workitems.add_workitem. | Ask an administrator for the permission. |

A feature without a state has no story and no status, so the sentence about specifications names it with "(no status)".

### A build brief changes no status

A build brief that is stored, merged, approved, registered or linked to a work item changes no status. Core has no rule that sets In Progress by itself. Only a person's start of a build sets a feature In progress.

A status that a person, an agent or an audit sets later stays.

---

## Chatting about a page

The **Chat** button is at the lower right of every page. It opens a panel in which you talk with an agent. Opening the panel costs nothing. Your first message starts the chat, and each message starts one paid turn. **Stop** ends the current turn. **End chat** ends the chat. Closing the panel ends nothing. You can have two live chats. A chat ends by itself about 15 minutes after you close Vertair in the browser. A live chat that is not open in any panel ends after the same time.

Each message tells the agent which page you are on: the name of the page, its address, and the id and the title of what is open. It never sends the page itself. The line "About:" shows this, and **Remove** leaves it out of your next message. The agent can read the work items, features, decisions, approvals and search results that you can read. The agent is told not to change them, and Vertair refuses a change that it makes with your access.

---

## Searching in Vertair

The **Search** button is in the header of every view, directly after the product name.
Type 2 to 200 characters and submit them, or a single digit from 1 to 9.

The search finds words, not meaning.
A result holds every word you typed, in any order, and a word also matches inside a longer word.
Upper and lower case do not matter for the letters A to Z. Every other character, such as `é` or `%`, matches only itself.

This is what it searches:

| Kind of record | What is searched |
|---|---|
| Decisions and work items | The id, the external key, the name, the description, a story's fields, and the comments |
| Documents in the library's repositories | The document's id, its path, and its text, including saved changes that are not merged yet |
| Documents outside the repositories, such as uploaded files | The document's id and its file name only, not its text |

A decision is also found by its number.
Type the number alone, as `14`, or after the word "decision", as `decision 14`.
The number is written in the digits 0 to 9 and does not start with 0.

The results come in three groups: decisions, work items and documents.
A group shows its first 20 results and the number of all its matches. Add a word to narrow a long list.

The search does not cover agents' session transcripts and messages, chats, prototypes, ontology nodes, history or administration records.

---

## Connecting VS Code (Optional)

If you want to develop interactively inside the container:

1. Open VS Code on your laptop
2. `Cmd+Shift+P` → "Remote-SSH: Connect to Host" → select `vertair-cloud`
3. Open folder: `/home/vertair/vertair/projects/<project-name>`
4. Open a terminal — you're now on the HQ droplet inside the project directory

---

## Troubleshooting

**Container won't build**

```bash
docker compose build --no-cache
```

**Container exits immediately**

```bash
docker compose logs
# Verify docker-compose.yml has: command: tail -f /dev/null
```

**Agent docs not visible inside container**

```bash
docker compose exec dev ls /agent-docs
# If empty, check the volume mount in docker-compose.yml:
# - ../../setup:/agent-docs:ro
```

With no `AGENT_CHANNEL_SUFFIX` set, the container consumes every agent in the installed modules' manifests except the two PM Agents, which carry `exception`: archivist, backend, devops, frontend, quality and refinement. It reads the manifests through the agent-docs mount, and a suffix no agent owns makes it exit at start with an error naming the suffix.

**Claude Code not found inside container**

```bash
# Rebuild — Claude Code is installed at image build time
docker compose build --no-cache
docker compose up -d
```

**ScrumMaster not routing to this project**

- Confirm `PROJECT_NAME` in `.env` matches the project name recorded on the work items in `core`
- Confirm the agent runtime is running: `docker compose exec dev ps aux | grep runtime/main.ts`
- Check ScrumMaster logs: `cd ~/vertair/services/scrummaster && docker compose logs`

**A pull request's build failed because of Jenkins, not the code**

You normally do nothing. When a build fails outside the project's own stages (in `Resolve` or `Queue merge to dev`, at checkout, or because Jenkins restarted), ScrumMaster starts the Jenkins job `pull-request-rebuild`. The job starts that pull request's build once more and starts no agent. Each head commit gets this one re-run; if the same commit fails that way again, Core records it on the work item instead. If you want the extra build yourself, send the job's trigger by hand, as `setup/JenkinsConfig.md` ("Infrastructure failure → one more build") shows.

**A work item got a comment that its pull request has no build, or its verification has no report**

ScrumMaster writes one such comment when an open pull request goes without a build longer than 60 minutes, or a verification goes without a report longer than 90 minutes. The comment changes no status. To change the bounds for a project, give its entry in `services/scrummaster/registry/projects.json` the optional setting `"stallMinutes": { "pullRequestBuild": 60, "verification": 90 }`, each a whole number of minutes above zero, and restart ScrumMaster.

---

**See also**: `ClaudeInstructions.md` for full system setup (Jira, webhook, Redis, ScrumMaster, Jenkins).
