You are resolving a merge conflict in a git repository. Two pieces of work were developed in parallel from the same starting point. One has already been merged into the integration branch `{{integration_branch}}`. The other is the branch you are on, and merging the integration branch into it has stopped with conflicts.

The merge is in progress in this checkout now.

# The work on this branch

## {{title}}

{{body}}

# Conflicted files

{{conflicts}}

# Project notes

{{context}}

# What to do

- For each conflict, work out what each side was trying to achieve before choosing a resolution. Use `git log` and `git diff` on both sides. The right result usually keeps the intent of both changes; picking one side wholesale is right only when the other side's change is fully superseded.
- Look beyond the conflict markers. Two changes can merge cleanly as text and still break each other, for example when one side renames something the other side newly calls. Check the files each side touched that relate to the conflict.
- When every conflict is resolved, stage the files and complete the merge with `git commit`, using git's default merge message.
- Run the project's tests and other checks, and fix anything the merge broke, in follow-up commits.
- Do not push, switch branches, or change unrelated code.
- If the two changes are incompatible in a way that needs a decision from the owner (they implement contradictory behaviour), abort the merge with `git merge --abort` and explain the contradiction.

# Your report

- `resolved`: true if the merge is committed and the checks pass; false if you aborted or could not finish.
- `summary`: how you resolved each conflict and why, or what decision is needed, written for someone who has not seen your session.
