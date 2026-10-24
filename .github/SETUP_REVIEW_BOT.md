# Enabling the PR review bots

> The workflows and configuration in this folder are already in place. To make "every pull request
> must be reviewed" actually bind, three steps remain in the GitHub repository UI.

## 1. Add the review API key to the repository secrets

Open `https://github.com/difr/DeepCopilot/settings/secrets/actions`, click **New repository
secret** and add:

| Name | Value |
| ---- | ----- |
| `OPENAI_API_KEY` | your OpenAI API key (from https://platform.openai.com/api-keys) |

Never write the key into any code or workflow file.

## 2. Enable the official Copilot code review (optional, recommended)

Requires a Copilot Pro / Business / Enterprise subscription.

- Personal account: `https://github.com/settings/copilot` → enable **Code review**
- Organization: `https://github.com/organizations/<ORG>/settings/copilot/policies` → enable
  **Copilot code review**

Once enabled, `copilot-review.yml` requests Copilot as a reviewer and it leaves inline comments.
Without the subscription the workflow does not block anything — it simply skips.

## 3. Configure branch protection (the step that makes review mandatory)

Open `https://github.com/difr/DeepCopilot/settings/branches` and choose **Add branch protection
rule**:

- **Branch name pattern**: `main` (adjust if your default branch differs)
- Tick:
  - **Require a pull request before merging**
    - Require approvals → **1**
    - Dismiss stale pull request approvals when new commits are pushed
  - **Require status checks to pass before merging**
    - Require branches to be up to date before merging
    - Add these two checks (each must have run at least once before it appears in the list):
      - `ai-review`
      - `AI Review Gate`
  - **Require conversation resolution before merging**
  - **Do not allow bypassing the above settings** (administrators go through a PR too)
  - **Restrict who can push to matching branches** (leave empty to forbid direct pushes entirely)

After saving, nobody can push to `main` directly. Merging requires:

1. an open pull request
2. the AI review check green
3. at least one approval
4. every conversation resolved

## 4. Verify

1. Create a branch: `git checkout -b test/review-bot`
2. Change a line, push it
3. Open a pull request against `main` on GitHub
4. You should see:
   - `AI Code Review (OpenAI)` and `Request Copilot Review` running under the Actions tab
   - Copilot appearing among the reviewers (with the subscription)
   - the reviewer leaving inline comments in English — the language is set by `LANGUAGE` in
     `ai-review.yml`
   - the **Merge** button greyed out until every required check passes and someone approves

## Files

| File | Purpose |
| ---- | ------- |
| `.github/workflows/ai-review.yml` | automated AI review plus the `AI Review Gate` required check |
| `.github/workflows/copilot-review.yml` | adds the official Copilot as a pull request reviewer |
| `.github/pull_request_template.md` | the shared pull request description template |
| `.github/copilot-instructions.md` | project context for Copilot and the review bot |
| `.github/SETUP_REVIEW_BOT.md` | this guide |

> Once the settings above are in place, this file can be deleted or archived so it stops showing
> up at the repository root.
