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

### GitHub repository access

Course staff permissions in PrairieLearn and GitHub repository permissions are managed separately — adding or removing someone on the **Staff** page does not change who has access to the GitHub repository. You only need GitHub repository access if you want to view the repository on GitHub, clone it to work on your computer, or manage GitHub collaborators; you do **not** need GitHub access to edit files in the browser, grade student work, or sync the course in PrairieLearn.

!!! note "Seeing a 404 (Page not found) or `Repository not found` error?"

    Course repositories are private. Instead of showing "Access denied," GitHub displays a **404 (Page not found)** page in the browser — or `Repository not found` when running `git clone` — if your GitHub account doesn't have access yet, you are signed in to a different GitHub account, or you haven't accepted your pending repository invitation.

#### Granting yourself access (course Owners)

If you are a course Owner on hosted PrairieLearn (such as `us.prairielearn.com`) and your repository URL starts with `github.com/PrairieLearn/`:

1. Open your course in PrairieLearn and click **Course settings** (under **Course** in the sidebar).
2. Scroll to the **Access to GitHub repository** section and click **Grant myself access**.
3. Enter your **GitHub username** (not your email address or profile URL) and click **Grant access**. If you don't have a GitHub account yet, [create a free account](https://github.com/signup) first; you can find an existing username by clicking your profile picture in the top-right corner of GitHub.
4. Click **Accept the invitation on GitHub** in the confirmation banner on **Course settings** (or open the invitation email from GitHub) while signed in as that user. This activates GitHub Admin access, which gives you full control of the repository including adding other staff. If you lose the banner, check your [GitHub notifications](https://github.com/notifications) or click **Grant myself access** again. If you are already a collaborator on the repository, your permissions are updated to Admin immediately without a new invitation.

!!! note "Self-hosted servers and repositories outside the `PrairieLearn` organization"

    Self-service access granting is only available on hosted PrairieLearn for repositories in the `PrairieLearn` organization on `github.com`. If you don't see the **Access to GitHub repository** section — for example, on a self-hosted PrairieLearn server — or your repository is hosted in another GitHub organization or platform, contact your repository administrator, server administrator, or an existing course Owner to request access.

#### Granting access to TAs, co-instructors, and other staff

Even if you don't plan to use GitHub yourself, grant yourself Admin access first using the steps above. Do not enter a TA's username into **Grant myself access**, as it grants full Admin privileges to the repository.

Once you have accepted your GitHub invitation so your Admin access is active:

1. Click **grant other people access on GitHub** below the **Grant myself access** button on **Course settings** (or open **Settings → Collaborators and teams** on GitHub) and click **Add people**.
2. Enter each person's **GitHub username** (not their email address) and choose a GitHub role — typically **Write** for TAs or staff who will edit course content via branches and pull requests, **Admin** for co-instructors who also need to manage collaborators, or **Read** for view-only access. Each person must accept their GitHub repository invitation (in email or GitHub notifications) before they can view or clone the repository.

Because PrairieLearn staff permissions and GitHub permissions are separate, staff who will sync merged changes into PrairieLearn also need **Editor** or **Owner** access on the **Staff** page, and former staff must be removed from GitHub separately when they leave the course.

#### If you are not a course Owner

The **Grant myself access** button is only available to course Owners. You can check your own course role and see who the course Owners are on the **Staff** page in the sidebar.

Ask a course Owner to add you to the repository and send them your **GitHub username** (not your email address). If you don't have a GitHub account yet, [create a free account](https://github.com/signup) first. If the course Owner doesn't have GitHub access yet, share this page with them so they can grant themselves Admin access first. Once they add you, accept the GitHub repository invitation in your email or on GitHub to activate your access.

### Working with Git locally

Once you have access to your course's repository, follow the [local installation instructions](installing.md) to get PrairieLearn running on your computer. You can find and copy your repository's URL from the **Repository** field on **Course settings**. From there, you can edit your course content in your preferred file editor and preview the changes locally.

We recommend the [GitHub flow](https://docs.github.com/en/get-started/quickstart/github-flow): users should clone the course repository, check out a new branch, push their changes to the branch, and open a pull request. Once their changes have been reviewed, approved, and merged into the course's [configured branch](#which-branch-prairielearn-syncs-from), an instructor with **Editor** or **Owner** permissions in the course can navigate to the **Sync** page of the course and sync the changes into PrairieLearn with the **Pull from remote git repository** button.

If you're new to Git, the following resources can help get you started:

- [Git book](https://git-scm.com/book/en/v2)
- [Software Carpentry's git course](https://swcarpentry.github.io/git-novice/)
- [tryGit tutorial](https://try.github.io/)

You can use any Git client you like on your computer. The [`git` CLI](https://git-scm.com/downloads) is available on all platforms. Some popular graphical clients are [GitHub Desktop](https://desktop.github.com) and [SourceTree](https://www.sourcetreeapp.com).

## Which branch PrairieLearn syncs from

Each course is configured with a single branch, which is shown in the "Branch" field on the course settings page. "Pull from remote git repository" only pulls from that branch, and edits made in the in-browser editor are only pushed to that branch. Other branches in the repository are ignored, so you can push work-in-progress branches without affecting your live course; merge them into the configured branch when you want them synced.

PrairieLearn does **not** use your repository's default branch on GitHub. Changing the default branch in your GitHub repository settings has no effect on which branch PrairieLearn syncs from.

Instructors can't change the configured branch themselves. If you want PrairieLearn to sync from a different branch (for example, because you are renaming `master` to `main`), email [support@prairielearn.com](mailto:support@prairielearn.com) with your course's URL and the new branch name. If you run your own PrairieLearn server, an administrator can change it on the administrator "Courses" page. To avoid failed syncs, ask for the change at the same time as you rename the branch.

If the configured branch no longer exists in the repository, syncing will fail with an error like `Branch "master" does not exist in the remote git repository.` This usually means the branch was renamed or deleted on GitHub; ask for the course's branch to be updated as described above.

This only applies to syncing on a PrairieLearn server. When you [run PrairieLearn locally](installing.md), it uses whatever is checked out in your local course directory, so you can switch branches with `git checkout` as usual.
