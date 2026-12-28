# Editing and syncing course content

All course content in PrairieLearn lives in a [Git](https://git-scm.com/) repository, typically hosted on [GitHub](https://github.com/). That repository is synced to/from PrairieLearn.

![High-level sync overview](dev-guide/high-level.d2){pad="0" scale="1"}

There are two ways to edit your content: through the in-browser editor in PrairieLearn, and by interacting directly with the repository.

## In-browser editor

If you don't want to set up Docker on your computer and use Git/GitHub directly, you can access and edit all content directly in PrairieLearn via the **Files** tab that appears on supported pages. When you save an edit to a file, your change is automatically synced to your GitHub repository. Note that you must have **Editor** or **Owner** permissions in the course to edit files; you do not need separate access to the GitHub repository to use the in-browser editor or sync the course.

The in-browser editor is great for getting started with PrairieLearn and can work well for managing content with a small number of instructors. However, with a large course staff, you may want to exert more control over changes via software engineering best practices like code reviews or continuous integration. For that, you can use Git and GitHub as discussed in the next section.

## Git/GitHub

Since your course content is a Git repository hosted on GitHub, you can work directly with the underlying repository on your computer. This has a number of benefits:

- You can develop and test content locally without impacting your live questions or assessments.
- You can require code review to ensure that changes are validated by multiple people on your course staff.
- If you wish, you can use continuous integration services to automatically test and validate changes to your content.

To get started, make sure you have [access to your course's GitHub repository](#github-repository-access) (you can find and copy its URL from the **Repository** field on **Course settings**). Next, follow the [local installation instructions](installing.md) to get PrairieLearn running on your computer. From there, you can edit your course content in your preferred file editor and preview the changes locally.

We recommend the [GitHub flow](https://docs.github.com/en/get-started/quickstart/github-flow): users should clone the course repository, check out a new branch, push their changes to the branch, and open a pull request. Once their changes have been reviewed, approved, and merged into the course's [configured branch](#which-branch-prairielearn-syncs-from), an instructor with **Editor** or **Owner** permissions in the course can navigate to the **Sync** page of the course and sync the changes into PrairieLearn with the **Pull from remote git repository** button.

If you're new to Git, the following resources can help get you started:

- [Git book](https://git-scm.com/book/en/v2)
- [Software Carpentry's git course](https://swcarpentry.github.io/git-novice/)
- [tryGit tutorial](https://try.github.io/)

You can use any Git client you like on your computer. The [`git` CLI](https://git-scm.com/downloads) is available on all platforms. Some popular graphical clients are [GitHub Desktop](https://desktop.github.com) and [SourceTree](https://www.sourcetreeapp.com).

### Symbolic links

Use relative symbolic links that stay inside the course repository and do not reference `.git`. Put any `..` components at the beginning of the target. For example, `serverFilesCourse/utils/shared.py` can link to `../lib/shared.py`. If a pull rejects a link, fix it in Git and sync again.

Linking a file or directory into a client files directory can expose its contents to students. Link only the files you intend to share.

## GitHub repository access

Course staff permissions in PrairieLearn and GitHub repository permissions are managed separately — adding or removing someone on the **Staff** page does not change their GitHub access. You only need GitHub access to view the repository on GitHub, clone it locally, or manage collaborators; you do **not** need GitHub access to edit files in the browser, grade student work, or sync the course.

Because course repositories are private, visiting the repository on GitHub or running `git clone` without access — or before accepting your GitHub invitation — shows a **404 (Page not found)** or `Repository not found` error.

### Granting yourself access (course Owners)

On hosted PrairieLearn, if your course repository is in the `PrairieLearn` organization on `github.com`:

1. Open **Course settings** (under **Course** in the sidebar), scroll to **Access to GitHub repository**, and click **Grant myself access**.
2. Enter your GitHub username (not your email address) and click **Grant access**.
3. Accept the GitHub invitation from the confirmation banner or email to activate GitHub Admin access.

If you don't see the **Access to GitHub repository** section (for example, on a self-hosted server) or your repository is hosted outside the `PrairieLearn` organization, contact your repository administrator, server administrator, or an existing course Owner for access.

### Granting access to TAs and other staff

Grant yourself Admin access first — do not enter a TA's username into **Grant myself access**, since it grants full Admin privileges. Once you have accepted your invitation, click **grant other people access on GitHub** on **Course settings** (or **Settings → Collaborators and teams** on GitHub) to invite staff by GitHub username.

Typically grant **Write** access for TAs editing content via pull requests, **Admin** for co-instructors who also manage collaborators, or **Read** for view-only access. Staff who will sync changes into PrairieLearn also need **Editor** or **Owner** access on the **Staff** page, and former staff must be removed from GitHub separately when they leave.

### If you are not a course Owner

The **Grant myself access** button is only available to course Owners. Check the **Staff** page to see who the course Owners are, ask one to add your GitHub username to the repository (if they don't have GitHub access yet, they can grant themselves access first), and accept the GitHub invitation once sent.

## Which branch PrairieLearn syncs from

Each course is configured with a single branch, which is shown in the **Branch** field on the **Course settings** page. **Pull from remote git repository** only pulls from that branch, and edits made in the in-browser editor are only pushed to that branch. Other branches in the repository are ignored, so you can push work-in-progress branches without affecting your live course; merge them into the configured branch when you want them synced.

PrairieLearn does **not** use your repository's default branch on GitHub. Changing the default branch in your GitHub repository settings has no effect on which branch PrairieLearn syncs from.

Instructors can't change the configured branch themselves. If you want PrairieLearn to sync from a different branch (for example, because you are renaming `master` to `main`), email [support@prairielearn.com](mailto:support@prairielearn.com) with your course's URL and the new branch name. If you run your own PrairieLearn server, an administrator can change it on the administrator **Courses** page. To avoid failed syncs, ask for the change at the same time as you rename the branch.

If the configured branch no longer exists in the repository, syncing will fail with an error like `Branch "master" does not exist in the remote git repository.` This usually means the branch was renamed or deleted on GitHub; ask for the course's branch to be updated as described above.

This only applies to syncing on a PrairieLearn server. When you [run PrairieLearn locally](installing.md), it uses whatever is checked out in your local course directory, so you can switch branches with `git checkout` as usual.
