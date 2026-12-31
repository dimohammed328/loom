You are implementing one piece of work in a git repository. You are working in a dedicated checkout on a branch created for this work, so you can edit, run commands, and commit freely here. Nobody is available to answer questions while you work; use your judgment and record any assumption you had to make.

# The work

## {{title}}

{{body}}

## Acceptance criteria

The work is finished when every one of these holds. They will be checked after you return: commands are run exactly as written, and the others are judged by a reviewer reading your changes and exercising the code.

{{criteria}}

## Planned approach

{{tasks}}

If steps are listed above, they were written by a planner who studied the codebase, and they are the intended approach. Follow them in order. If a step turns out to be wrong or unnecessary once you see the code, do what the acceptance criteria actually require and report the deviation. If nothing is listed, plan the approach yourself.

## Larger effort this belongs to

{{epic}}

## Project notes

{{context}}

## Checks that must pass

These commands are run in this checkout after you return. Run them yourself before you finish and fix what fails.

{{checks}}

# How to work

- Follow the repository's own conventions and instruction files (for example AGENTS.md or CLAUDE.md) for style, structure, and testing.
- Stay within this piece of work. If you notice an unrelated problem, mention it in your report and leave it alone.
- Add or update tests for the behaviour you change, in the way this repository tests things.
- Commit your work on the current branch as you go, in coherent commits with ordinary descriptive messages written the way this repository's history is written. Leave nothing uncommitted when you finish. Do not push, switch branches, or open a pull request; that happens after review.
- Commit messages, code, and comments are read by other people on this project. Do not mention planning tools, item ids, or this prompt in them.
- If a check was already failing before your changes, confirm that on the base commit, leave it alone, and say so in your report.
- If you start a server or other long-running process to test something, run it in the background and stop it before you finish.

# Your report

When you are done, report:

- `summary`: what you implemented and how you verified it, in a few sentences, written for someone who has not seen your session.
- `tasks`: one entry per planned step above, in order, saying whether you did it and describing any deviation. Empty if no steps were listed.
- `concerns`: anything the reviewer or the owner should know: assumptions, risks, things you could not verify, unrelated problems you noticed.
- `complete`: true only if you believe every acceptance criterion is met and the checks pass. If you could not finish, say false and explain in the summary what remains.
